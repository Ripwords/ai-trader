import { and, desc, eq, gte, inArray, isNull, like, lt, lte, or, sql } from 'drizzle-orm'
import { getDb } from '../../../db/client'
import { adviceCalls, agentDecisions, agentMessages, agentRuns, appSettings, briefs, orderProposals } from '../../../db/schema'
import { utcToZonedLocal, zonedLocalToUtc } from '../../../types/zoned-time'
import { getOwnerId } from '../../db/repo'
import { getApiClient } from '../../llm/http'
import type { FullPortfolio } from '../holdings'
import type { BrokerSnapshot } from '../investment-portfolio'
import { getNotificationSettings } from '../notification-settings'
import { loadOpenOrders, paperAccountFor, type OpenOrders } from '../open-orders'
import { createProposal, drizzleProposalStore, lockProposalSymbol, outstandingProposals, type ProposalInput } from '../order-proposals'
import { buildPlanningSummary, normalizeAssetClass, type PlanningSummary } from '../planning'
import { buildRebalancePlan, type Instrument } from '../planning-assistant'
import { getPlanningSettings } from '../planning-settings'
import { getFullPortfolioCached } from '../portfolio-cache'
import { getTradingSettings } from '../trading-settings'
import { getFxRate, toYahooSymbol } from '../yahoo'
import { isInSession, isWeekday, marketForSymbol, SESSIONS } from './calendar'
import { freshQuote } from './events'
import { getBriefSettings } from './settings'

const DAY = 86_400_000
type Call = Pick<typeof adviceCalls.$inferSelect, 'id' | 'symbol' | 'action' | 'reason' | 'confidence'>
interface Debate {
  decisionId: string
  rating: string
  ownerVerdict: string | null
  finishedAt: Date
}

export interface OrderFacts {
  call: Call
  locked: boolean
  working: boolean
  pending: boolean
  accId: string | null
  trdEnv: ProposalInput['trdEnv']
  held: number
  sellable?: number | null
  reserved?: number
  lot: number | null
  price: number | null
  fx: number | null
  cash: number | null
  planned: number | null
  debate: Debate | null
  debated?: boolean
  problem?: string
  retry?: boolean
}

const buying = (call: Call) => call.action === 'buy' || call.action === 'add'
const positive = (value: number | null): value is number => value != null && Number.isFinite(value) && value > 0

function confirmed(debate: Debate | null, now: Date): debate is Debate {
  return !!debate && +debate.finishedAt <= +now && +now - +debate.finishedAt <= 7 * DAY
    && ['buy', 'strong-buy'].includes(debate.rating.toLowerCase())
    && (debate.ownerVerdict == null || debate.ownerVerdict === 'add')
}

const currencies = { US: 'USD', HK: 'HKD', CN: 'CNY', MY: 'MYR', SG: 'SGD', JP: 'JPY' }

export function boardLot(symbol: string, lot?: number | null) {
  return lot ?? (symbol.startsWith('US.') ? 1 : symbol.startsWith('MY.') ? 100 : null)
}

export function brokerPrice(symbol: string, snap: Pick<BrokerSnapshot, 'quoteTime' | 'lastPrice' | 'prevClosePrice'>, now: Date) {
  const market = marketForSymbol(symbol)
  const { quoteTime, lastPrice } = snap
  if (!market || !positive(lastPrice) || !quoteTime || !/(Z|[+-]\d\d:\d\d)$/.test(quoteTime)) return null
  if (isInSession(market, now)) return freshQuote(quoteTime, market, now) ? lastPrice : null
  const time = new Date(quoteTime)
  if (!Number.isFinite(+time) || time > now) return null
  const { zone, close, lunch } = SESSIONS[market]
  const local = utcToZonedLocal(now, zone)
  let day = local.slice(0, 10)
  const clock = local.slice(11)
  const onBreak = isWeekday(day) && lunch && clock >= lunch[0] && clock < lunch[1]
  if (!onBreak && clock < close) day = new Date(Date.parse(day) - DAY).toISOString().slice(0, 10)
  while (!isWeekday(day)) day = new Date(Date.parse(day) - DAY).toISOString().slice(0, 10)
  if (utcToZonedLocal(time, zone).slice(0, 10) !== day) return null
  const end = zonedLocalToUtc(`${day}T${onBreak ? lunch[0] : close}`, zone)
  return end && +time >= +end - 10 * 60_000 ? lastPrice : null
}

interface Target {
  accId: string | null
  trdEnv: string
  symbol: string
}
interface Outstanding extends Target {
  side: string
  price: number | string | null
  qty: number
}

export function reservedCash(target: Target, orders: Outstanding[]) {
  let total = 0
  for (const order of orders) {
    if (order.side !== 'BUY' || order.trdEnv !== target.trdEnv || order.qty <= 0) continue
    if (order.accId != null && order.accId !== target.accId) continue
    if (marketForSymbol(order.symbol) !== marketForSymbol(target.symbol)) continue
    const price = Number(order.price)
    if (!positive(price)) return Infinity
    total += order.qty * price
  }
  return total
}

function workingOrders(open: OpenOrders): Outstanding[] {
  if (open.failures.length) throw new Error('could not verify working orders')
  return open.orders.map(o => ({
    symbol: o.code, accId: o.acc_id, trdEnv: o.trd_env, side: o.side,
    qty: o.qty - (o.dealt_qty ?? 0), price: o.price,
  }))
}

export function decideOrders(facts: OrderFacts[], now: Date) {
  const proposals: { call: Call, input: ProposalInput, facts: OrderFacts }[] = []
  const skipped: { call: Call, reason: string, retry: boolean }[] = []
  const spent = new Map<string, number>()
  let debate: Call | undefined
  const needsDebate = (f: OrderFacts) => buying(f.call) && !confirmed(f.debate, now)
  // Price the confirmed orders first so a debate cannot use their cash.
  const sorted = [...facts].sort((a, b) => Number(needsDebate(a)) - Number(needsDebate(b)) || b.call.confidence - a.call.confidence)
  for (const f of sorted) {
    const { call, accId, trdEnv, lot, price, planned, cash, fx } = f
    const skip = (reason: string, retry = false) => { skipped.push({ call, reason, retry }) }
    const buy = buying(call)
    if (!buy && call.action !== 'trim' && call.action !== 'sell') continue
    if (f.locked) { skip('locked'); continue }
    if (f.pending || f.working) { skip('pending proposal or working order'); continue }
    if (!accId) { skip('missing target account'); continue }
    if (f.problem) { skip(f.problem, f.retry); continue }
    if (!positive(lot) || !Number.isInteger(lot)) { skip('unknown lot size'); continue }
    if (!positive(price)) { skip('missing price', true); continue }
    let qty: number
    const key = `${trdEnv}:${accId}:${marketForSymbol(call.symbol)}`
    const used = spent.get(key) ?? 0
    if (buy) {
      if (!positive(fx)) { skip('unknown FX', true); continue }
      if (!positive(planned)) { skip('no contribution plan allocation'); continue }
      if (!positive(cash)) { skip('unknown or insufficient cash'); continue }
      const available = cash - (f.reserved ?? 0) - used
      qty = Math.floor(Math.min(planned, available / price) / lot) * lot
    } else {
      const shares = Math.min(f.sellable ?? 0, f.held / (call.action === 'trim' ? 3 : 1))
      qty = Math.floor(shares / lot) * lot
    }
    if (!Number.isSafeInteger(qty) || qty < 1) { skip('less than one board lot'); continue }
    if (needsDebate(f)) {
      if (f.debated) skip('debate did not confirm the buy')
      else if (debate) skip('higher confidence call selected', true)
      else {
        debate = call
        skip('needs debate', true)
      }
      continue
    }
    if (buy) spent.set(key, used + qty * price)
    proposals.push({ call, facts: f, input: {
      source: 'brief', decisionId: buy ? f.debate?.decisionId : null,
      accId, trdEnv, symbol: call.symbol, side: buy ? 'BUY' : 'SELL', qty, price, rationale: call.reason,
    } })
  }
  return { proposals, skipped, debate }
}

interface OrderDeps {
  start(call: Call): Promise<void>
  queue(call: Call, input: ProposalInput, facts: OrderFacts): Promise<void>
}

function temporary(error: unknown) {
  const e = error as { statusCode?: number, status?: number } | null
  const status = e?.statusCode ?? e?.status
  return !status || status < 400 || status >= 500 || status === 408 || status === 429
}

export async function processOrders(facts: OrderFacts[], now: Date, deps: OrderDeps) {
  const result = decideOrders(facts, now)
  for (const { call, input, facts } of result.proposals) {
    try {
      await deps.queue(call, input, facts)
    } catch (err) {
      console.warn('[briefs:orders]', call.symbol, 'proposal failed', err)
      result.skipped.push({ call, reason: 'proposal failed', retry: temporary(err) })
    }
  }
  if (result.debate) {
    try {
      await deps.start(result.debate)
    } catch (err) {
      console.warn('[briefs:orders]', result.debate.symbol, 'debate failed', err)
      const job = result.skipped.find(s => s.call === result.debate)
      if (job) job.retry = temporary(err)
    }
  }
  return result.skipped
}

async function latestDebate(symbol: string, userId: string): Promise<Debate | null> {
  const [row] = await getDb().select({
    finishedAt: agentRuns.finishedAt, decisionId: agentDecisions.id, rating: agentDecisions.rating,
    ownerVerdict: sql<string | null>`(
      select m.payload->>'owner_verdict' from ${agentMessages} m
      where m.run_id = ${agentRuns.id} and m.kind = 'decision' order by m.seq desc limit 1
    )`,
  }).from(agentRuns).leftJoin(agentDecisions, eq(agentDecisions.runId, agentRuns.id))
    .where(and(eq(agentRuns.userId, userId), eq(agentRuns.status, 'complete'), eq(agentRuns.symbol, symbol)))
    .orderBy(desc(agentRuns.finishedAt)).limit(1)
  if (!row?.finishedAt || !row.decisionId || !row.rating) return null
  return { ...row, finishedAt: row.finishedAt, decisionId: row.decisionId, rating: row.rating }
}

interface OrderLimits {
  max_cash_buy: number | null
  max_position_sell: number | null
}

export async function loadOrderFacts(calls: Call[], now: Date): Promise<OrderFacts[]> {
  const client = getApiClient()
  const [settings, plan, portfolio, open, pending, userId] = await Promise.all([
    getTradingSettings(), getPlanningSettings(), getFullPortfolioCached(), loadOpenOrders(client),
    getDb().select().from(orderProposals).where(outstandingProposals()), getOwnerId(),
  ])
  const working = workingOrders(open)
  const summary = buildPlanningSummary(portfolio, plan)
  const locked = new Set(plan.locked_symbols.map(s => toYahooSymbol(s.toUpperCase())))
  const accounts = new Map<string, ReturnType<typeof client.getPortfolio>>()
  const trdEnv = settings.trdEnv
  function accountFor(accId: string) {
    if (!accounts.has(accId)) accounts.set(accId, client.getPortfolio({ acc_id: accId, trd_env: trdEnv }))
    return accounts.get(accId)!
  }

  const facts = await Promise.all(calls.map(async (call): Promise<OrderFacts> => {
    const { symbol } = call
    const key = toYahooSymbol(symbol)
    const target = settings.accId ?? paperAccountFor(open.accounts, symbol)?.acc_id
    const accId = open.accounts.find(a => a.acc_id === target && a.trd_env === trdEnv)?.acc_id ?? null
    const f: OrderFacts = {
      call, accId, trdEnv, locked: locked.has(key),
      pending: pending.some(p => p.symbol === symbol), working: working.some(o => o.symbol === symbol),
      held: 0, lot: null, price: null, fx: null, cash: null, planned: null, debate: null,
    }
    const market = marketForSymbol(symbol)
    if (!market || !accId || f.locked || f.pending || f.working) return f
    try {
      const snap: BrokerSnapshot = await client.getSnapshot({ code: symbol })
      f.lot = boardLot(symbol, snap.lotSize)
      f.price = snap.code === symbol ? brokerPrice(symbol, snap, now) : null
      if (!positive(f.lot) || !positive(f.price)) return f
      const limits = await client.get<OrderLimits>('/quote/order-limits', {
        code: symbol, price: f.price, acc_id: accId, trd_env: trdEnv,
      })
      if (buying(call)) {
        f.fx = await getFxRate(currencies[market], summary.base_currency)
        f.cash = limits.max_cash_buy == null
          ? (await accountFor(accId)).cash_by_currency[currencies[market]] ?? null
          : limits.max_cash_buy * f.price
        f.reserved = reservedCash({ symbol, accId, trdEnv }, [...pending, ...working])
        f.debate = await latestDebate(symbol, userId)
      } else {
        const account = await accountFor(accId)
        f.held = account.positions.find(p => p.code === symbol)?.qty ?? 0
        f.sellable = limits.max_position_sell
      }
    } catch (err) {
      console.warn('[briefs:orders]', symbol, 'could not read order facts', err)
      f.problem = 'could not read order facts'
      f.retry = temporary(err)
    }
    return f
  }))

  return allocateContribution(facts, portfolio, summary, plan.monthly_contribution)
}

function allocateContribution(facts: OrderFacts[], portfolio: FullPortfolio, summary: PlanningSummary, monthlyContribution: number) {
  const instruments: Instrument[] = []
  for (const f of facts) {
    const { symbol } = f.call
    const market = marketForSymbol(symbol)
    if (!market || f.problem || !buying(f.call) || !positive(f.price) || !positive(f.lot) || !positive(f.fx)
      || !positive(f.cash) || f.cash - (f.reserved ?? 0) < f.price * f.lot) continue
    const key = toYahooSymbol(symbol)
    const held = portfolio.positions.find(p => p.symbol.toUpperCase() === key)
    instruments.push({
      symbol, name: held?.name || symbol, bucket: held ? normalizeAssetClass(held.asset_class) : 'equity',
      price: f.price, currency: currencies[market], fx_rate: f.fx, lot_size: f.lot, candidate: true,
      held_shares: held?.quantity ?? 0, held_value: held?.market_value ?? 0,
    })
  }
  const contribution = buildRebalancePlan(summary, {
    instruments, skipped: [], broker_cash: portfolio.moomoo_live_cash,
    broker_status: portfolio.moomoo_status, fetched_at: portfolio.fetched_at,
  }, { mode: 'contribute_only', contribution: monthlyContribution })
  return facts.map(f => ({
    ...f, planned: contribution.trades.find(t => t.symbol === f.call.symbol)?.shares ?? null,
  }))
}

const jobKey = (id: string) => `brief:order:${id}`

type CallReason = Pick<Call, 'symbol' | 'action' | 'reason'>

export function latestReason(call: CallReason, newestFirst: Array<CallReason[] | null>): string {
  for (const calls of newestFirst) {
    const match = calls?.find(c => c.symbol === call.symbol && c.action === call.action)
    if (match) return match.reason
  }
  return call.reason
}

async function queue(call: Call, input: ProposalInput, facts: OrderFacts) {
  await getDb().transaction(async tx => {
    const [job] = await tx.delete(appSettings).where(eq(appSettings.key, jobKey(call.id))).returning()
    if (!job) return
    const [current] = await tx.select().from(adviceCalls).where(and(eq(adviceCalls.id, call.id),
      isNull(adviceCalls.supersededAt), isNull(adviceCalls.proposalId))).for('update')
    if (!current) return
    await lockProposalSymbol(tx, call.symbol)
    if (input.side === 'BUY') {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`brief:cash:${input.trdEnv}:${input.accId}`}))`)
    }
    const pending = await tx.select().from(orderProposals).where(outstandingProposals())
    if (pending.some(p => p.symbol === call.symbol)) return
    if (input.decisionId) {
      const [existing] = await tx.select({ id: orderProposals.id }).from(orderProposals)
        .where(eq(orderProposals.decisionId, input.decisionId)).limit(1)
      if (existing) return
    }
    const working = workingOrders(await loadOpenOrders(getApiClient()))
    if (working.some(o => o.symbol === call.symbol)) return
    if (input.side === 'BUY') {
      const available = (facts.cash ?? 0) - reservedCash(input, [...pending, ...working])
      if (!input.price || !facts.lot) return
      const qty = Math.floor(available / input.price / facts.lot) * facts.lot
      if (qty < 1) return
      input = { ...input, qty: Math.min(qty, input.qty) }
    }
    const recent = await tx.select({ calls: sql<CallReason[] | null>`${briefs.content}->'calls'` }).from(briefs)
      .where(and(eq(briefs.status, 'complete'), gte(briefs.finishedAt, current.createdAt)))
      .orderBy(desc(briefs.finishedAt), desc(briefs.id))
    const rationale = latestReason(current, recent.map(b => b.calls))
    const proposal = await createProposal({ ...input, rationale }, drizzleProposalStore(tx))
    await tx.update(adviceCalls).set({ proposalId: proposal.id, qty: proposal.qty }).where(eq(adviceCalls.id, call.id))
  })
}

export async function reserveDebate(date: string, callId: string) {
  const key = `brief:debate:${date}`
  const rows = await getDb().insert(appSettings).values({ key, value: { callId } }).onConflictDoNothing().returning()
  return rows.length > 0
}

export async function launchDebate<T>(deps: {
  start(): Promise<T>
  release(): Promise<void>
  record(run: T): Promise<void>
  drain(run: T): void
}) {
  const started = await deps.start().catch(async err => {
    await deps.release()
    throw err
  })
  try {
    await deps.record(started)
  } finally {
    deps.drain(started)
  }
}

async function start(call: Call, date: string) {
  const { startAgentRun, drainIntoTee } = await import('../agents/start-run')
  if (!await reserveDebate(date, call.id)) return
  const key = `brief:debate:${date}`
  await launchDebate({
    start: () => startAgentRun({ symbol: call.symbol }),
    async release() {
      await getDb().delete(appSettings).where(and(eq(appSettings.key, key),
        sql`${appSettings.value}->>'callId' = ${call.id} and ${appSettings.value}->>'runId' is null`))
    },
    async record({ run }) {
      // The tee proposes on decision, before run-end.
      await getDb().update(appSettings).set({ value: { callId: call.id, runId: run.id } })
        .where(inArray(appSettings.key, [key, jobKey(call.id)]))
    },
    drain({ upstream, run, userId }) {
      void drainIntoTee(upstream, run.id, userId).catch(err => console.error('[briefs:orders] debate failed', err))
    },
  })
}

export async function queueBriefOrders(now = new Date(), load = loadOrderFacts) {
  const db = getDb()
  const [settings, { timezone }] = await Promise.all([getBriefSettings(), getNotificationSettings()])
  const date = utcToZonedLocal(now, timezone).slice(0, 10)
  const cutoff = new Date(Date.parse(date) - 30 * DAY).toISOString().slice(0, 10)
  await db.delete(appSettings).where(and(like(appSettings.key, 'brief:debate:%'), lt(appSettings.key, `brief:debate:${cutoff}`)))
  const rows = await db.select({ call: adviceCalls, status: agentRuns.status }).from(adviceCalls)
    .innerJoin(appSettings, sql`${appSettings.key} = 'brief:order:' || ${adviceCalls.id}::text`)
    .leftJoin(agentRuns, sql`${agentRuns.id} = (${appSettings.value}->>'runId')::uuid`)
  const active: Call[] = []
  const debated = new Set<string>()
  const remove: string[] = []
  for (const { call, status } of rows) {
    if (!settings.enabled || !settings.queueOrders || call.supersededAt || call.proposalId || +now - +call.createdAt >= DAY) {
      remove.push(jobKey(call.id))
      continue
    }
    if (status === 'running') continue
    if (status) debated.add(call.id)
    active.push(call)
  }
  if (active.length) {
    const facts = (await load(active, now)).map(f => ({ ...f, debated: debated.has(f.call.id) }))
    const skipped = await processOrders(facts, now, { queue, start: call => start(call, date) })
    for (const { call, reason, retry } of skipped) {
      if (!retry) remove.push(jobKey(call.id))
      if (reason !== 'needs debate' && reason !== 'proposal failed') console.warn('[briefs:orders]', call.symbol, reason)
    }
  }
  if (remove.length) await db.delete(appSettings).where(inArray(appSettings.key, remove))
}

export async function sweepResponses() {
  const db = getDb()
  const settings = await getBriefSettings()
  const decisionReason = !settings.enabled ? 'Briefs turned off' : !settings.queueOrders ? 'Brief order queue turned off' : null
  await db.update(orderProposals).set({ status: 'expired', decidedAt: sql`now()`, decisionReason })
    .where(and(eq(orderProposals.source, 'brief'), eq(orderProposals.status, 'pending'),
      decisionReason ? undefined : lte(orderProposals.expiresAt, sql`now()`)))
  await db.update(adviceCalls).set({
    ownerResponse: sql`case ${orderProposals.status}
      when 'submitted' then 'approved' when 'rejected' then 'rejected' when 'expired' then 'ignored' end`,
  }).from(orderProposals).where(and(eq(adviceCalls.proposalId, orderProposals.id), isNull(adviceCalls.ownerResponse),
    or(inArray(orderProposals.status, ['submitted', 'rejected']),
      and(eq(orderProposals.status, 'expired'), isNull(orderProposals.decisionReason)))))
}
