import { and, desc, eq, gte, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm'
import { getDb } from '../../../db/client'
import { adviceCalls, agentDecisions, appSettings, briefs, orderProposals } from '../../../db/schema'
import { utcToZonedLocal, zonedLocalToUtc } from '../../../types/zoned-time'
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
import { isTreasuryFund } from '../treasury-funds'
import { getDailyBars, getFxRate, getYahooQuote, toYahooSymbol } from '../yahoo'
import { isInSession, isWeekday, marketForSymbol, MARKET_INDEX, SESSIONS } from './calendar'
import { freshQuote } from './events'
import { boardLot, saleShares } from './positions'
import { getBriefSettings } from './settings'

const DAY = 86_400_000
/** Longer than any exchange holiday. */
const MAX_WAIT = 14 * DAY
type Call = Pick<typeof adviceCalls.$inferSelect, 'id' | 'briefId' | 'symbol' | 'action' | 'reason' | 'confidence'> & { decisionId: string }

interface Budget {
  limit: number
  currency: string
  /** When the owner's calendar month began. */
  since: Date
}

export function monthStart(now: Date, timezone: string): Date {
  const local = `${utcToZonedLocal(now, timezone).slice(0, 7)}-01T00:00`
  return zonedLocalToUtc(local, timezone)!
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
  budget?: Budget
  lot: number | null
  price: number | null
  fx: number | null
  cash: number | null
  planned: number | null
  problem?: string
  retry?: boolean
}

const buying = (call: Call) => call.action === 'buy' || call.action === 'add'
const positive = (value: number | null): value is number => value != null && Number.isFinite(value) && value > 0

const currencies = { US: 'USD', HK: 'HKD', CN: 'CNY', MY: 'MYR', SG: 'SGD', JP: 'JPY' }

export { boardLot }

type BrokerPriceInput = Pick<BrokerSnapshot, 'quoteTime' | 'lastPrice' | 'prevClosePrice'>

export function brokerPrice(symbol: string, snap: BrokerPriceInput, now: Date) {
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

interface Confirmation {
  /** When the market's index last moved: the end of its last real session. */
  index: Date | null
  /** The stock's own price and its time, from Yahoo. */
  price: number
  at: Date | null
}

/**
 * Out of hours, a price `brokerPrice` refuses: the close was early, the weekday was a holiday, or a thin stock last
 * traded well before the bell. Yahoo must agree on the price, and the index must show no session since.
 */
export function confirmedPrice(symbol: string, snap: BrokerPriceInput, now: Date, { index, price, at }: Confirmation) {
  const market = marketForSymbol(symbol)
  const { quoteTime, lastPrice } = snap
  if (!market || isInSession(market, now) || !positive(lastPrice) || !quoteTime || !/(Z|[+-]\d\d:\d\d)$/.test(quoteTime)) return null
  // Free feeds lag by 15 minutes, so wait until the last trades have arrived.
  if (!index || !at || +now - +index < 20 * 60_000 || +new Date(quoteTime) > +now) return null
  const day = (time: Date) => utcToZonedLocal(time, SESSIONS[market].zone).slice(0, 10)
  if (day(new Date(quoteTime)) !== day(index) || day(at) !== day(index)) return null
  return Math.abs(price / lastPrice - 1) <= 0.01 ? lastPrice : null
}

async function confirmPrice(symbol: string, snap: BrokerPriceInput, now: Date) {
  const market = marketForSymbol(symbol)
  if (!market || isInSession(market, now)) return null
  const [index, quote] = await Promise.all([getYahooQuote(MARKET_INDEX[market]), getYahooQuote(symbol)])
  if (!quote?.lastPrice || quote.currency !== currencies[market]) return null
  const time = (raw: string | null | undefined) => raw ? new Date(raw) : null
  return confirmedPrice(symbol, snap, now, { index: time(index?.updateTime), price: quote.lastPrice, at: time(quote.updateTime) })
}

/** Whether the stock's market has traded a whole session since the call. `sessions` are the dates its index traded. */
export function orderExpired(symbol: string, createdAt: Date, now: Date, sessions: string[]): boolean {
  const market = marketForSymbol(symbol)
  const age = +now - +createdAt
  if (age < DAY) return false
  if (!market || age >= MAX_WAIT) return true
  const { zone, open, close } = SESSIONS[market]
  const [made, local] = [utcToZonedLocal(createdAt, zone), utcToZonedLocal(now, zone)]
  let dates = sessions
  if (!dates.length) {
    dates = Array.from({ length: Math.ceil(age / DAY) + 1 }, (_, i) => utcToZonedLocal(new Date(+createdAt + i * DAY), zone).slice(0, 10))
      .filter(isWeekday)
  }
  return dates.some(date => `${date}T${open}` > made && `${date}T${close}` <= local)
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

// Proposal prices have six decimal places. Keep the lot cost integral and never round available cash up.
const SCALE = 1_000_000
function cashUnits(value: number, round: 'up' | 'down') {
  const units = Math.round(value * SCALE)
  if (round === 'up' && units / SCALE < value) return units + 1
  if (round === 'down' && units / SCALE > value) return units - 1
  return units
}

function availableUnits(cash: number, reserved = 0) {
  return cashUnits(cash, 'down') - cashUnits(reserved, 'up')
}

function affordableShares(available: number, price: number, lot: number, fx = 1) {
  if (!Number.isSafeInteger(available) || available <= 0) return 0
  const cost = cashUnits(price, 'up') * lot * fx
  return Math.floor(available / cost) * lot
}

export function reservedCash(target: Target, orders: Outstanding[]) {
  let total = 0
  for (const order of orders) {
    if (order.side !== 'BUY' || order.trdEnv !== target.trdEnv || order.qty <= 0) continue
    if (order.accId != null && order.accId !== target.accId) continue
    if (marketForSymbol(order.symbol) !== marketForSymbol(target.symbol)) continue
    const price = Number(order.price)
    if (!positive(price)) return Infinity
    total += order.qty * cashUnits(price, 'up')
  }
  return total / SCALE
}

function workingOrders(open: OpenOrders): Outstanding[] {
  if (open.failures.length) throw new Error('could not verify working orders')
  return open.orders.map(o => ({
    symbol: o.code, accId: o.acc_id, trdEnv: o.trd_env, side: o.side,
    qty: o.qty - (o.dealt_qty ?? 0), price: o.price,
  }))
}

export function decideOrders(facts: OrderFacts[]) {
  const proposals: { call: Call, input: ProposalInput, facts: OrderFacts }[] = []
  const skipped: { call: Call, reason: string, retry: boolean }[] = []
  const spentUnits = new Map<string, number>()
  const sorted = [...facts].sort((a, b) => b.call.confidence - a.call.confidence)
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
    const used = spentUnits.get(key) ?? 0
    if (buy) {
      if (!positive(fx)) { skip('unknown FX', true); continue }
      if (!positive(planned)) { skip('no contribution plan allocation'); continue }
      if (!positive(cash)) { skip('unknown or insufficient cash'); continue }
      const available = availableUnits(cash, f.reserved) - used
      qty = Math.min(Math.floor(planned / lot) * lot, affordableShares(available, price, lot))
    } else {
      qty = saleShares(f.held, lot, call.action === 'trim', f.sellable ?? 0)
    }
    if (!Number.isSafeInteger(qty) || qty < 1) { skip('less than one board lot'); continue }
    if (buy) spentUnits.set(key, used + qty * cashUnits(price, 'up'))
    proposals.push({ call, facts: f, input: {
      source: 'brief', decisionId: call.decisionId,
      accId, trdEnv, symbol: call.symbol, side: buy ? 'BUY' : 'SELL', qty, price, rationale: call.reason,
    } })
  }
  return { proposals, skipped }
}

interface OrderDeps {
  queue(call: Call, input: ProposalInput, facts: OrderFacts): Promise<void>
}

function temporary(error: unknown) {
  const e = error as { statusCode?: number, status?: number } | null
  const status = e?.statusCode ?? e?.status
  return !status || status < 400 || status >= 500 || status === 408 || status === 429
}

export async function processOrders(facts: OrderFacts[], deps: OrderDeps) {
  const result = decideOrders(facts)
  for (const { call, input, facts } of result.proposals) {
    try {
      await deps.queue(call, input, facts)
    } catch (err) {
      console.warn('[briefs:orders]', call.symbol, 'proposal failed', err)
      result.skipped.push({ call, reason: 'proposal failed', retry: temporary(err) })
    }
  }
  return result.skipped
}

interface OrderLimits {
  max_cash_buy: number | null
  max_position_sell: number | null
}

export async function loadOrderFacts(calls: Call[], now: Date): Promise<OrderFacts[]> {
  const client = getApiClient()
  const [settings, plan, { timezone }, portfolio, open, pending] = await Promise.all([
    getTradingSettings(), getPlanningSettings(), getNotificationSettings(), getFullPortfolioCached(), loadOpenOrders(client),
    getDb().select().from(orderProposals).where(outstandingProposals()),
  ])
  const working = workingOrders(open)
  const summary = portfolio.ghostfolio_status === 'ok' && !portfolio.positions_unavailable
    ? buildPlanningSummary(portfolio, plan) : null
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
      held: 0, lot: null, price: null, fx: null, cash: null, planned: null,
    }
    const market = marketForSymbol(symbol)
    if (!market || !accId || f.locked || f.pending || f.working) return f
    if (buying(call) && !summary) return { ...f, problem: 'Ghostfolio holdings unavailable', retry: true }
    try {
      const snap: BrokerSnapshot = await client.getSnapshot({ code: symbol })
      f.lot = boardLot(symbol, snap.lotSize)
      f.price = snap.code === symbol ? brokerPrice(symbol, snap, now) ?? await confirmPrice(symbol, snap, now) : null
      if (!positive(f.lot) || !positive(f.price)) return f
      const limits = await client.get<OrderLimits>('/quote/order-limits', {
        code: symbol, price: f.price, acc_id: accId, trd_env: trdEnv,
      })
      if (buying(call) && summary) {
        f.fx = await getFxRate(currencies[market], summary.base_currency)
        f.cash = limits.max_cash_buy == null
          ? (await accountFor(accId)).cash_by_currency[currencies[market]] ?? null
          : limits.max_cash_buy * cashUnits(f.price, 'up') / SCALE
        f.reserved = reservedCash({ symbol, accId, trdEnv }, [...pending, ...working])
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

  if (!summary) return facts
  const budget = { limit: plan.monthly_contribution, currency: summary.base_currency, since: monthStart(now, timezone) }
  const buys = facts.filter(f => buying(f.call) && !f.problem)
  if (!buys.length) return facts
  const remaining = await remainingContribution(getDb(), budget)
  if (remaining === null) {
    for (const f of buys) Object.assign(f, { problem: 'unknown committed contribution', retry: true })
    return facts
  }
  allocateContribution(buys, portfolio, summary, remaining)
  for (const f of buys) f.budget = budget
  return facts
}

type Transaction = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0]

async function remainingContribution(db: ReturnType<typeof getDb> | Transaction, budget: Budget) {
  const buys = await db.select({ symbol: orderProposals.symbol, price: orderProposals.price, qty: orderProposals.qty })
    .from(orderProposals)
    .where(and(eq(orderProposals.source, 'brief'), eq(orderProposals.side, 'BUY'), gte(orderProposals.createdAt, budget.since),
      inArray(orderProposals.status, ['pending', 'submitting', 'submitted'])))
  let remaining = cashUnits(budget.limit, 'down')
  for (const buy of buys) {
    const market = marketForSymbol(buy.symbol)
    const price = Number(buy.price)
    if (!market || !positive(price)) return null
    const fx = await getFxRate(currencies[market], budget.currency)
    if (!positive(fx)) return null
    remaining -= buy.qty * cashUnits(price, 'up') * fx
  }
  return Math.max(0, remaining / SCALE)
}

function allocateContribution(facts: OrderFacts[], portfolio: FullPortfolio, summary: PlanningSummary, monthlyContribution: number) {
  const instruments: Instrument[] = []
  for (const f of facts) {
    const { symbol } = f.call
    const market = marketForSymbol(symbol)
    if (!market || f.problem || !buying(f.call) || !positive(f.price) || !positive(f.lot) || !positive(f.fx)
      || !positive(f.cash) || affordableShares(availableUnits(f.cash, f.reserved), f.price, f.lot) < f.lot) continue
    const key = toYahooSymbol(symbol)
    const held = portfolio.positions.find(p => p.symbol.toUpperCase() === key)
    instruments.push({
      symbol, name: held?.name || symbol, bucket: isTreasuryFund(symbol) ? 'bond' : held ? normalizeAssetClass(held.asset_class) : 'equity',
      price: f.price, currency: currencies[market], fx_rate: f.fx, lot_size: f.lot, candidate: true,
      held_shares: held?.quantity ?? 0, held_value: held?.market_value ?? 0,
    })
  }
  const contribution = buildRebalancePlan(summary, {
    instruments, skipped: [], broker_cash: portfolio.moomoo_live_cash,
    broker_status: portfolio.moomoo_status, fetched_at: portfolio.fetched_at,
  }, { mode: 'contribute_only', contribution: monthlyContribution })
  for (const f of facts) f.planned = contribution.trades.find(t => t.symbol === f.call.symbol)?.shares ?? null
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
      if (!facts.budget) return
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`brief:budget:${facts.budget.since.toISOString()}`}))`)
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`brief:cash:${input.trdEnv}:${input.accId}`}))`)
    }
    const pending = await tx.select().from(orderProposals).where(outstandingProposals())
    if (pending.some(p => p.symbol === call.symbol)) return
    if (input.decisionId) {
      const [existing] = await tx.select({ id: orderProposals.id }).from(orderProposals)
        .where(and(eq(orderProposals.decisionId, input.decisionId),
          or(ne(orderProposals.source, 'brief'), ne(orderProposals.status, 'expired'),
            sql`${orderProposals.decisionReason} is distinct from 'Superseded by a later brief'`))).limit(1)
      if (existing) return
    }
    const working = workingOrders(await loadOpenOrders(getApiClient()))
    if (working.some(o => o.symbol === call.symbol)) return
    if (input.side === 'BUY') {
      if (!input.price || !facts.lot || !facts.fx || !facts.budget) return
      const remaining = await remainingContribution(tx, facts.budget)
      if (remaining === null) throw new Error('unknown committed contribution')
      const reserved = reservedCash(input, [...pending, ...working])
      const qty = Math.min(
        affordableShares(availableUnits(facts.cash ?? 0, reserved), input.price, facts.lot),
        affordableShares(availableUnits(remaining), input.price, facts.lot, facts.fx),
      )
      if (qty < 1) return
      input = { ...input, qty: Math.min(qty, input.qty) }
    }
    const recent = await tx.select({ calls: sql<CallReason[] | null>`${briefs.content}->'calls'` }).from(briefs)
      .where(and(eq(briefs.status, 'complete'), gte(briefs.finishedAt, current.createdAt)))
      .orderBy(desc(briefs.finishedAt), desc(briefs.id))
    const rationale = latestReason(current, recent.map(b => b.calls))
    const proposal = await createProposal({ ...input, rationale }, drizzleProposalStore(tx))
    await tx.update(adviceCalls).set({ proposalId: proposal.id, qty: current.qty ?? proposal.qty }).where(eq(adviceCalls.id, call.id))
  })
}

async function expired({ symbol, createdAt }: Pick<typeof adviceCalls.$inferSelect, 'symbol' | 'createdAt'>, now: Date) {
  const market = marketForSymbol(symbol)
  const old = market && +now - +createdAt >= DAY
  const bars = old ? await getDailyBars(MARKET_INDEX[market], 30) : []
  return orderExpired(symbol, createdAt, now, bars.map(b => b.time))
}

export async function queueBriefOrders(now = new Date(), load = loadOrderFacts) {
  const db = getDb()
  const settings = await getBriefSettings()
  const rows = await db.select({ call: adviceCalls, decisionId: agentDecisions.id }).from(adviceCalls)
    .innerJoin(appSettings, sql`${appSettings.key} = 'brief:order:' || ${adviceCalls.id}::text`)
    .innerJoin(briefs, eq(briefs.id, adviceCalls.briefId))
    .leftJoin(agentDecisions, sql`${agentDecisions.runId} = (${briefs.content}->'research'->${adviceCalls.symbol}->>'runId')::uuid`)
  const active: Call[] = []
  const remove: string[] = []
  for (const { call, decisionId } of rows) {
    if (!settings.enabled || !settings.queueOrders || !decisionId || call.supersededAt || call.proposalId || await expired(call, now)) {
      remove.push(jobKey(call.id))
      continue
    }
    active.push({ ...call, decisionId })
  }
  if (active.length) {
    const skipped = await processOrders(await load(active, now), { queue })
    for (const { call, reason, retry } of skipped) {
      if (!retry) remove.push(jobKey(call.id))
      if (reason !== 'proposal failed') console.warn('[briefs:orders]', call.symbol, reason)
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
