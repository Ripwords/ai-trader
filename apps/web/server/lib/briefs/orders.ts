import { and, desc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import { getDb } from '../../../db/client'
import { adviceCalls, agentDecisions, agentMessages, agentRuns, appSettings, orderProposals } from '../../../db/schema'
import { utcToZonedLocal } from '../../../types/zoned-time'
import { getOwnerId } from '../../db/repo'
import { getApiClient } from '../../llm/http'
import { getNotificationSettings } from '../notification-settings'
import { loadOpenOrders, paperAccountFor } from '../open-orders'
import { createProposal, drizzleProposalStore, type ProposalInput } from '../order-proposals'
import { buildPlanningSummary, normalizeAssetClass } from '../planning'
import { buildRebalancePlan } from '../planning-assistant'
import { getPlanningSettings } from '../planning-settings'
import { getFullPortfolioCached } from '../portfolio-cache'
import { loadRebalanceInputs } from '../rebalance-inputs'
import { getTradingSettings } from '../trading-settings'
import { getFxRate, toYahooSymbol } from '../yahoo'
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
  lot: number | null
  price: number | null
  fx: number | null
  cash: number | null
  planned: number | null
  debate: Debate | null
  debated?: boolean
  problem?: string
}

const buying = (call: Call) => call.action === 'buy' || call.action === 'add'
const positive = (value: number | null): value is number => value != null && Number.isFinite(value) && value > 0

function confirmed(debate: Debate | null, now: Date): debate is Debate {
  return !!debate && +debate.finishedAt <= +now && +now - +debate.finishedAt <= 7 * DAY
    && ['buy', 'strong-buy'].includes(debate.rating.toLowerCase())
    && (debate.ownerVerdict == null || debate.ownerVerdict === 'add')
}

export function decideOrders(facts: OrderFacts[], now: Date) {
  const proposals: { call: Call, input: ProposalInput }[] = []
  const skipped: { call: Call, reason: string }[] = []
  const balances = new Map<string, number>()
  let debate: Call | undefined
  for (const f of [...facts].sort((a, b) => b.call.confidence - a.call.confidence)) {
    const { call, accId, trdEnv, lot, price, planned, cash, fx } = f
    const skip = (reason: string) => { skipped.push({ call, reason }) }
    const buy = buying(call)
    if (!buy && call.action !== 'trim' && call.action !== 'sell') continue
    if (f.locked) { skip('locked'); continue }
    if (f.pending || f.working) { skip('pending proposal or working order'); continue }
    if (!accId) { skip('missing target account'); continue }
    if (buy && !confirmed(f.debate, now)) {
      if (f.debated) skip('debate did not confirm the buy')
      else if (debate) skip('higher confidence call selected')
      else {
        debate = call
        skip('needs debate')
      }
      continue
    }
    if (f.problem) { skip(f.problem); continue }
    if (!positive(lot) || !Number.isInteger(lot)) { skip('unknown lot size'); continue }
    if (!positive(price)) { skip('missing price'); continue }
    let qty: number
    if (buy) {
      if (!positive(planned)) { skip('no contribution plan allocation'); continue }
      if (!positive(fx)) { skip('unknown FX'); continue }
      if (!positive(cash)) { skip('unknown or insufficient cash'); continue }
      const available = balances.get(accId) ?? cash
      qty = Math.floor(Math.min(planned, available / (price * fx)) / lot) * lot
      balances.set(accId, available - qty * price * fx)
    } else {
      qty = Math.floor(f.held / (call.action === 'trim' ? 3 : 1) / lot) * lot
    }
    if (!Number.isSafeInteger(qty) || qty < 1) { skip('less than one board lot'); continue }
    proposals.push({ call, input: {
      source: 'brief', decisionId: buy ? f.debate?.decisionId : null,
      accId, trdEnv, symbol: call.symbol, side: buy ? 'BUY' : 'SELL', qty, price, rationale: call.reason,
    } })
  }
  return { proposals, skipped, debate }
}

interface OrderDeps {
  start(call: Call): Promise<void>
  queue(call: Call, input: ProposalInput): Promise<void>
}

export async function processOrders(facts: OrderFacts[], now: Date, deps: OrderDeps) {
  const result = decideOrders(facts, now)
  for (const { call, input } of result.proposals) await deps.queue(call, input)
  if (result.debate) await deps.start(result.debate)
  return result.skipped
}

export async function cashInBase(
  balances: Record<string, number>, base: string, rate: typeof getFxRate,
): Promise<number | null> {
  if (!balances || !Object.keys(balances).length) return null
  let total = 0
  for (const [currency, amount] of Object.entries(balances)) {
    if (!Number.isFinite(amount)) return null
    if (!amount) continue
    const fx = await rate(currency, base)
    if (!positive(fx)) return null
    total += amount * fx
  }
  return total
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

function outstanding() {
  return or(eq(orderProposals.status, 'submitting'),
    and(eq(orderProposals.status, 'pending'), gt(orderProposals.expiresAt, sql`now()`)))
}

async function loadOrderFacts(calls: Call[]): Promise<OrderFacts[]> {
  const client = getApiClient()
  const [settings, plan, portfolio, open, pending, userId] = await Promise.all([
    getTradingSettings(), getPlanningSettings(), getFullPortfolioCached(), loadOpenOrders(client),
    getDb().select().from(orderProposals).where(outstanding()), getOwnerId(),
  ])
  if (open.failures.length) throw new Error('could not verify working orders')
  const summary = buildPlanningSummary(portfolio, plan)
  const locked = new Set(plan.locked_symbols.map(s => toYahooSymbol(s.toUpperCase())))
  const targets = calls.map(call => {
    const key = toYahooSymbol(call.symbol)
    const side = buying(call) ? 'BUY' : 'SELL'
    const accId = settings.accId ?? paperAccountFor(open.accounts, call.symbol)?.acc_id
    const account = open.accounts.find(a => a.acc_id === accId && a.trd_env === settings.trdEnv)
    return {
      call, key, accId: account?.acc_id ?? null, trdEnv: settings.trdEnv, locked: locked.has(key),
      pending: pending.some(p => p.symbol === call.symbol && p.side === side),
      working: open.orders.some(o => o.code === call.symbol && o.side === side),
    }
  })
  const eligible = targets.filter(t => !t.locked && !t.pending && !t.working && t.accId)
  const candidates = eligible.map(({ key, call }) => {
    const held = portfolio.positions.find(p => p.symbol.toUpperCase() === key)
    return { symbol: call.symbol, bucket: held ? normalizeAssetClass(held.asset_class) : 'equity' as const }
  })
  const inputs = await loadRebalanceInputs(portfolio, summary, candidates)
  const buys = new Set(eligible.filter(t => buying(t.call)).map(t => t.key))
  const contribution = buildRebalancePlan(summary, {
    ...inputs, instruments: inputs.instruments.filter(i => buys.has(i.symbol.toUpperCase()) && positive(i.price) && positive(i.fx_rate)),
  }, { mode: 'contribute_only', contribution: summary.cashflow.monthly_savings })

  async function accountData(accId: string) {
    const account = await client.getPortfolio({ acc_id: accId, trd_env: settings.trdEnv })
    const cash = await cashInBase(account.cash_by_currency, summary.base_currency, getFxRate)
    return { cash, positions: account.positions }
  }

  const accounts = new Map<string, ReturnType<typeof accountData>>()
  for (const { accId } of eligible) {
    if (accId && !accounts.has(accId)) accounts.set(accId, accountData(accId))
  }
  return Promise.all(targets.map(async target => {
    const { key, accId, call } = target
    const instrument = inputs.instruments.find(i => i.symbol.toUpperCase() === key)
    const account = accId ? await accounts.get(accId) : null
    const problem = inputs.skipped.find(i => toYahooSymbol(i.symbol) === key)?.reason
    return {
      ...target, problem, held: account?.positions.find(p => p.code === call.symbol)?.qty ?? 0,
      lot: instrument?.lot_size ?? null, price: instrument?.price ?? null, fx: instrument?.fx_rate ?? null,
      cash: account?.cash ?? null, planned: contribution.trades.find(t => t.symbol.toUpperCase() === key)?.shares ?? null,
      debate: buying(call) ? await latestDebate(call.symbol, userId) : null,
    }
  }))
}

const jobKey = (id: string) => `brief:order:${id}`

async function queue(call: Call, input: ProposalInput) {
  await getDb().transaction(async tx => {
    const [job] = await tx.delete(appSettings).where(eq(appSettings.key, jobKey(call.id))).returning()
    if (!job) return
    const [current] = await tx.select().from(adviceCalls).where(and(eq(adviceCalls.id, call.id),
      isNull(adviceCalls.supersededAt), isNull(adviceCalls.proposalId))).for('update')
    if (!current) return
    if (input.decisionId) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.decisionId}))`)
    const [duplicate] = await tx.select({ id: orderProposals.id }).from(orderProposals).where(or(
      and(eq(orderProposals.symbol, call.symbol), eq(orderProposals.side, input.side), outstanding()),
      input.decisionId ? eq(orderProposals.decisionId, input.decisionId) : undefined,
    )).limit(1)
    if (duplicate) return
    const proposal = await createProposal(input, drizzleProposalStore(tx))
    await tx.update(adviceCalls).set({ proposalId: proposal.id, qty: proposal.qty }).where(eq(adviceCalls.id, call.id))
  })
}

export async function reserveDebate(date: string, callId: string) {
  const key = `brief:debate:${date}`
  const rows = await getDb().insert(appSettings).values({ key, value: { callId } }).onConflictDoNothing().returning()
  return rows.length > 0
}

async function start(call: Call, now: Date) {
  const { timezone } = await getNotificationSettings()
  const date = utcToZonedLocal(now, timezone).slice(0, 10)
  if (!await reserveDebate(date, call.id)) {
    const [owner] = await getDb().select({ id: sql<string>`${appSettings.value}->>'callId'` }).from(appSettings)
      .where(eq(appSettings.key, `brief:debate:${date}`))
    if (owner?.id !== call.id) {
      console.warn('[briefs:orders]', call.symbol, 'daily debate already used')
      await getDb().delete(appSettings).where(eq(appSettings.key, jobKey(call.id)))
    }
    return
  }
  const { startAgentRun, drainIntoTee } = await import('../agents/start-run')
  const { run, userId, upstream } = await startAgentRun({ symbol: call.symbol })
  // Mark the run before reading its first event. The tee proposes on decision, before run-end.
  await getDb().update(appSettings).set({ value: { callId: call.id, runId: run.id } })
    .where(inArray(appSettings.key, [`brief:debate:${date}`, jobKey(call.id)]))
  void drainIntoTee(upstream, run.id, userId).catch(err => console.error('[briefs:orders] debate failed', err))
}

export async function queueBriefOrders(now = new Date(), load = loadOrderFacts) {
  const db = getDb()
  const settings = await getBriefSettings()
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
    const facts = (await load(active)).map(f => ({ ...f, debated: debated.has(f.call.id) }))
    const skipped = await processOrders(facts, now, { queue, start: call => start(call, now) })
    for (const { call, reason } of skipped) {
      if (reason === 'needs debate') continue
      console.warn('[briefs:orders]', call.symbol, reason)
      remove.push(jobKey(call.id))
    }
  }
  if (remove.length) await db.delete(appSettings).where(inArray(appSettings.key, remove))
}

export async function sweepResponses() {
  const db = getDb()
  await db.update(orderProposals).set({ status: 'expired', decidedAt: sql`now()` })
    .where(and(eq(orderProposals.source, 'brief'), eq(orderProposals.status, 'pending'), lte(orderProposals.expiresAt, sql`now()`)))
  await db.update(adviceCalls).set({
    ownerResponse: sql`case ${orderProposals.status}
      when 'submitted' then 'approved' when 'rejected' then 'rejected' when 'expired' then 'ignored' end`,
  }).from(orderProposals).where(and(eq(adviceCalls.proposalId, orderProposals.id), isNull(adviceCalls.ownerResponse),
    inArray(orderProposals.status, ['submitted', 'rejected', 'expired'])))
}
