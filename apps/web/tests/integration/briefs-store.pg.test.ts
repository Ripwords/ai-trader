import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { adviceCalls, adviceGrades, agentDecisions, agentMessages, agentRuns, appSettings, briefResearch, briefs, notifications, orderProposals, users } from '../../db/schema'
import { queueBriefOrders, sweepResponses, type OrderFacts } from '../../server/lib/briefs/orders'
import { claimLiveConfirmation, releaseLiveConfirmation } from '../../server/llm/live-confirmations'
import { createProposal, drizzleProposalStore } from '../../server/lib/order-proposals'
import { checkBriefs } from '../../server/lib/briefs/checks'
import { liveSources } from '../../server/lib/briefs/gather'
import { claimFilingCheck } from '../../server/lib/briefs/events'
import { BRIEFS_PER_PAGE } from '../../server/lib/briefs/present'
import { EXPIRY_MINUTES } from '../../server/lib/briefs/slots'
import { getBriefDetail, getScorecardView, listBriefPage, requestMorningBrief } from '../../server/lib/briefs/read'
import type { BriefContent, BriefSlot } from '../../types/briefs'
import {
  claimBrief, insertEvent, failBrief, finishBrief, getBrief, latestCompletedBrief, listBriefs, openCalls,
  planBriefs, recordCalls, renewBriefLease, skipBrief, stageBrief,
} from '../../server/lib/briefs/store'

const working = vi.hoisted(() => vi.fn(async (): Promise<import('../../server/lib/open-orders').OpenOrders> => ({
  orders: [], failures: [], accounts: [],
})))
vi.mock('../../server/lib/agents/owner-context', () => ({ buildOwnerContext: async () => null }))
vi.mock('../../server/lib/yahoo', async original => ({
  ...await original<typeof import('../../server/lib/yahoo')>(),
  getFxRate: async (from: string, to: string) => from === to ? 1 : 0.25,
  resolveSymbol: async (symbol: string) => ({ status: 'resolved', symbol, name: symbol }),
}))
vi.mock('../../server/lib/open-orders', () => ({ loadOpenOrders: working }))
vi.mock('../../server/llm/http', () => ({ getApiClient: () => ({}) }))
let db: ReturnType<typeof drizzle>
vi.mock('../../db/client', () => ({ getDb: () => db }))
const now = new Date('2026-03-09T13:50Z')
const monthStart = new Date('2026-03-01T00:00Z')
const slot: BriefSlot = {
  kind: 'market_open', slotKey: 'market_open:US:2026-03-09', localDate: '2026-03-09', market: 'US', dueAt: now,
}
const result = {
  content: { headline: 'Test', summary: 'Test', calls: [], developments: [], gaps: [], watch: [] } satisfies BriefContent,
  sources: [],
}
const call = { symbol: 'US.X', action: 'buy' as const, confidence: 60, reason: 'growth', invalidation: 'loss' }

const url = process.env.BRIEFS_PG_URL

describe.skipIf(!url)('brief store on Postgres', () => {
  const schema = 'briefs_' + randomUUID().replaceAll('-', '')
  let pool: Pool

  beforeAll(async () => {
    const connection = new URL(url!)
    connection.searchParams.set('options', `-c search_path=${schema}`)
    pool = new Pool({ connectionString: connection.toString(), max: 10 })
    await pool.query(`create schema "${schema}"`)
    // Drizzle qualifies foreign keys and enums with public even when search_path is set.
    for (const migration of readMigrationFiles({ migrationsFolder: 'db/migrations' })) {
      for (const statement of migration.sql) {
        await pool.query(statement.replaceAll('"public".', `"${schema}".`))
      }
    }
    db = drizzle(pool)
  }, 60_000)

  afterAll(async () => {
    try {
      await pool.query(`drop schema if exists "${schema}" cascade`)
    } finally {
      await pool.end()
    }
  })

  beforeEach(async () => {
    await pool.query('truncate briefs, notifications, app_settings, order_proposals, users cascade')
  })

  it('plans twice, claims the oldest once across concurrent ticks and refuses a second live lease', async () => {
    const plan = { due: [{ ...slot, slotKey: 'later', dueAt: new Date(+now + 1) }, slot], expired: [] }
    expect(await planBriefs(plan, now)).toBe(2)
    expect(await planBriefs(plan, now)).toBe(0)
    const at = new Date(+now + 10)
    const claims = await Promise.all(Array.from({ length: 10 }, () => claimBrief(at)))
    expect(claims.filter(Boolean).map(b => b?.slotKey)).toEqual([slot.slotKey])
    expect(await claimBrief(at)).toBeNull()
  })

  it('fences an abandoned run before and after re-claim, including the outbox callback', async () => {
    await planBriefs({ due: [slot], expired: [] }, now)
    const first = (await claimBrief(now))!
    const later = first.leaseUntil!
    const publish = vi.fn()
    expect(await finishBrief(first, result, publish, later)).toBe(false)
    const second = (await claimBrief(later))!
    expect(second.claimGeneration).toBe(first.claimGeneration + 1)
    expect(await finishBrief(first, result, publish, later)).toBe(false)
    expect(await failBrief(first, 'late', later)).toBe(false)
    expect(await renewBriefLease(first, later)).toBe(false)
    expect(publish).not.toHaveBeenCalled()
    expect(await renewBriefLease(second, later)).toBe(true)
    expect(await finishBrief(second, result, publish, later)).toBe(true)
    expect(publish).toHaveBeenCalledOnce()
    expect(await latestCompletedBrief(later)).toBeNull()
    expect(await latestCompletedBrief(new Date(+later + 1))).toEqual(await getBrief(first.id))
  })

  it('rolls calls and completion back if outbox insertion fails, and supersedes only on change', async () => {
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    const message = { kind: 'brief', dedupeKey: `brief:${brief.id}`, subject: 'test', bodyText: 'test', bodyHtml: 'test' }
    await db.insert(notifications).values(message)
    await expect(finishBrief(brief, result, async tx => {
      await recordCalls(tx, brief.id, [call])
      await tx.insert(notifications).values(message)
    }, now)).rejects.toMatchObject({ cause: { code: '23505', constraint: 'notifications_dedupe_key_unique' } })
    expect(await db.select().from(adviceCalls)).toEqual([])
    expect(await getBrief(brief.id)).toMatchObject({ status: 'running', content: null, finishedAt: null })
    await finishBrief(brief, result, async tx => {
      await recordCalls(tx, brief.id, [call])
      await recordCalls(tx, brief.id, [call])
      await recordCalls(tx, brief.id, [{ ...call, action: 'sell' }])
    }, now)
    expect((await openCalls()).map(c => c.action)).toEqual(['sell'])
    expect(await db.select().from(adviceCalls)).toHaveLength(2)
  })

  it('skips expired and holiday slots, fails on the second attempt and reaps a dead final lease', async () => {
    await planBriefs({ due: [slot], expired: [{ ...slot, slotKey: 'expired' }] }, now)
    await failBrief((await claimBrief(now))!, 'first', now)
    await failBrief((await claimBrief(now))!, 'second', now)
    expect(await claimBrief(now)).toBeNull()
    await planBriefs({ due: [{ ...slot, slotKey: 'holiday' }], expired: [] }, now)
    await skipBrief((await claimBrief(now))!, 'holiday', now)
    await planBriefs({ due: [{ ...slot, slotKey: 'dead' }], expired: [] }, now)
    const first = (await claimBrief(now))!
    const second = (await claimBrief(first.leaseUntil!))!
    await planBriefs({ due: [], expired: [] }, second.leaseUntil!)
    expect((await listBriefs()).map(b => b.status).sort()).toEqual(['failed', 'failed', 'skipped', 'skipped'])
  })

  it('races two checks for the final daily slot and expires events at one hour', async () => {
    const add = (symbol: string) => insertEvent({
      ...slot, kind: 'event', slotKey: `event:${symbol}:move:${slot.localDate}`, trigger: { symbol },
    })
    expect(await add('US.A')).toBe('inserted')
    expect(await add('US.A')).toBe('duplicate')
    expect(await add('US.B')).toBe('inserted')
    expect((await Promise.all([add('US.C'), add('US.D')])).sort()).toEqual(['dropped', 'inserted'])
    const later = new Date(+now + 3_600_000)
    expect(await claimBrief(later)).toBeNull()
    await planBriefs({ due: [], expired: [] }, later)
    expect((await listBriefs()).map(b => b.status)).toEqual(['skipped', 'skipped', 'skipped'])
  })

  it('shares the filing interval across processes', async () => {
    expect((await Promise.all([claimFilingCheck(now), claimFilingCheck(now)])).filter(Boolean)).toHaveLength(1)
    expect(await claimFilingCheck(new Date(+now + 1_799_999))).toBe(false)
    expect(await claimFilingCheck(new Date(+now + 1_800_000))).toBe(true)
  })

  const trimFacts = async (calls: OrderFacts['call'][]): Promise<OrderFacts[]> => calls.map(call => ({
    call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: 'paper',
    held: 32, sellable: 32, lot: 1, price: 10, fx: 1, cash: null, planned: null,
  }))

  async function claimAt(at: Date) {
    await planBriefs({ due: [{ ...slot, slotKey: at.toISOString(), dueAt: at }], expired: [] }, at)
    return (await claimBrief(at))!
  }

  function backed(runId: string, rating = 'buy') {
    const research = { [call.symbol]: { runId, rating, ownerVerdict: rating === 'buy' ? 'add' : 'sell', finishedAt: now.toISOString() } }
    return { ...result, content: { ...result.content, research } }
  }

  async function saleResult() {
    const runId = await debate('complete', now, 'sell')
    return backed(runId, 'sell')
  }

  async function publishTrim(at: Date, reason: string, priceAtCall: number) {
    const brief = await claimAt(at)
    const trim = { ...call, action: 'trim' as const, reason }
    const content = { ...(await saleResult()).content, calls: [{ ...trim, sourceIds: [] }] }
    expect(await finishBrief(brief, { ...result, content }, async tx => {
      await recordCalls(tx, brief.id, [{ ...trim, priceAtCall }], at)
    }, at)).toBe(true)
    return brief.id
  }

  it('claims a live phrase once and releases only the refused phrase', async () => {
    const key = randomUUID() + '|LIVE PLACE BUY 1 US.NVDA NORMAL @ 100'
    const results = await Promise.all([claimLiveConfirmation(key), claimLiveConfirmation(key)])
    expect(results.sort()).toEqual([false, true])
    expect(await claimLiveConfirmation(key + '0')).toBe(true)
    await releaseLiveConfirmation(key)
    expect(await claimLiveConfirmation(key + '0')).toBe(false)
    expect(await claimLiveConfirmation(key)).toBe(true)
  })

  it('checks numeric terms without scale differences and only finishes the observed claim', async () => {
    const store = drizzleProposalStore()
    const p = await createProposal({
      source: 'ticket', symbol: 'MY.1066', side: 'BUY', qty: 100, price: 0.125, trdEnv: 'REAL', accId: '42',
    }, store)
    expect(await store.claim(p.id, { ...p, qty: 200 })).toBeNull()
    expect(await store.claim(p.id, { ...p, price: 0.126 })).toBeNull()
    const first = await store.claim(p.id, p)
    expect(first?.price).toBe(0.125)
    expect(await store.finish(p.id, { status: 'pending' }, new Date(0))).toBeNull()
    expect(await store.finish(p.id, { status: 'submitted', moomooOrderId: '42' }, first!.claimedAt)).toMatchObject({ status: 'submitted' })
    expect(await store.finish(p.id, { status: 'pending' }, first!.claimedAt)).toBeNull()
  })

  it.each(['hold', 'sell', 'no_view'] as const)('handles a pending trim followed by %s', async action => {
    await publishTrim(now, 'first', 10)
    await queueBriefOrders(now, trimFacts)
    const [old] = await db.select().from(orderProposals)
    const later = new Date(+now + 60_000)
    const next = await claimAt(later)
    const [decision] = await db.select().from(agentDecisions)
    await finishBrief(next, backed(decision!.runId, 'sell'), async tx => {
      await recordCalls(tx, next.id, [{ ...call, action, qty: 100 }], later)
    }, later)
    await queueBriefOrders(later, trimFacts)
    await sweepResponses()
    const orders = await db.select().from(orderProposals)
    if (action === 'no_view') {
      expect(orders).toEqual([old])
      return
    }
    expect(orders.find(o => o.id === old!.id)).toMatchObject({ status: 'expired', decisionReason: expect.stringMatching(/superseded/i) })
    expect((await db.select().from(adviceCalls)).every(c => c.ownerResponse === null)).toBe(true)
    if (action === 'sell') {
      expect(orders.find(o => o.status === 'pending')).toMatchObject({ qty: 32 })
      expect(await openCalls()).toMatchObject([{ qty: 100 }])
    } else expect(orders).toHaveLength(1)
  })

  it.each(['submitting', 'submitted'])('preserves a %s proposal when superseding its call', async status => {
    await publishTrim(now, 'first', 10)
    await queueBriefOrders(now, trimFacts)
    const [old] = await db.update(orderProposals).set({ status }).returning()
    const next = await claimAt(new Date(+now + 60_000))
    await finishBrief(next, result, async tx => {
      await recordCalls(tx, next.id, [{ ...call, action: 'hold' }], next.dueAt)
    }, next.dueAt)
    expect(await db.select().from(orderProposals)).toEqual([old])
  })

  it('replaces an unbacked trim with a backed trim that queues', async () => {
    const [old] = await db.insert(briefs).values({ ...slot, content: result.content, status: 'complete' }).returning()
    await db.insert(adviceCalls).values({ ...call, action: 'trim', briefId: old!.id, createdAt: now })
    const later = new Date(+now + 60_000)
    const briefId = await publishTrim(later, 'backed', 10)
    expect(await openCalls()).toMatchObject([{ briefId }])
    await queueBriefOrders(later, trimFacts)
    expect(await db.select().from(orderProposals)).toMatchObject([{ status: 'pending' }])
  })

  it('queues an exactly affordable Malaysian lot from a Yahoo-form decision', async () => {
    const runId = await debate('complete', now, 'buy')
    await db.update(agentDecisions).set({ symbol: '1066.KL' })
    await db.update(agentRuns).set({ symbol: '1066.KL' })
    const symbol = 'MY.1066'
    const brief = await claimAt(now)
    const research = { [symbol]: backed(runId).content.research[call.symbol]! }
    await finishBrief(brief, { ...result, content: { ...result.content, research } }, async tx => {
      await recordCalls(tx, brief.id, [{ ...call, symbol }], now)
    }, now)
    await queueBriefOrders(now, async calls => calls.map(call => ({
      call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: 'paper',
      held: 0, lot: 100, price: 1.36, fx: 1, cash: 136, planned: 100, budget: { limit: 136, currency: 'MYR', since: monthStart },
    })))
    expect(await db.select().from(orderProposals)).toMatchObject([{ symbol, qty: 100 }])
  })

  it('deducts this month’s committed purchases from every brief at the base currency rate', async () => {
    const brief = await claimAt(now)
    await finishBrief(brief, backed(await debate('complete', now, 'buy')), async tx => {
      await recordCalls(tx, brief.id, [call], now)
    }, now)
    for (const [i, status] of ['pending', 'submitting', 'submitted', 'rejected', 'expired', 'failed'].entries()) {
      const symbol = 'MY.' + (1066 + i)
      await db.insert(orderProposals).values({
        source: 'brief', symbol, side: 'BUY', qty: 100, price: '4', trdEnv: 'SIMULATE', status, createdAt: monthStart,
      })
    }
    const spent = { side: 'BUY', qty: 100, price: '4', trdEnv: 'SIMULATE', status: 'submitted' }
    await db.insert(orderProposals).values([
      { ...spent, source: 'brief', symbol: 'MY.2000', createdAt: new Date(+monthStart - 1) },
      { ...spent, source: 'ticket', symbol: 'MY.2001', createdAt: monthStart },
    ])
    await queueBriefOrders(now, async calls => calls.map(call => ({
      call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: 'paper',
      held: 0, lot: 1, price: 10, fx: 1, cash: 2000, planned: 50, budget: { limit: 500, currency: 'USD', since: monthStart },
    })))
    expect(await db.select().from(orderProposals).where(eq(orderProposals.symbol, call.symbol))).toMatchObject([{ qty: 20 }])
  })

  it('caps overlapping sweeps for different accounts at the same monthly contribution', async () => {
    const brief = await claimAt(now)
    const calls = [call, { ...call, symbol: 'US.Y' }]
    const research = Object.fromEntries(await Promise.all(calls.map(async c => {
      const runId = await debate('complete', now, 'buy')
      await db.update(agentDecisions).set({ symbol: c.symbol }).where(eq(agentDecisions.runId, runId))
      return [c.symbol, backed(runId).content.research[call.symbol]!]
    })))
    await finishBrief(brief, { ...result, content: { ...result.content, research } }, async tx => {
      await recordCalls(tx, brief.id, calls, now)
    }, now)
    await Promise.all(calls.map(c => queueBriefOrders(now, async rows => rows.filter(r => r.symbol === c.symbol).map(call => ({
      call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: call.symbol,
      held: 0, lot: 1, price: 10, fx: 1, cash: 2000, planned: 40, budget: { limit: 500, currency: 'USD', since: monthStart },
    })))))
    expect((await db.select().from(orderProposals)).map(p => p.qty).sort()).toEqual([10, 40])
  })

  it('queues with the last finished repeat even when it arrives during pricing, keeping the first call for grading', async () => {
    const briefId = await publishTrim(now, 'first', 10)
    const later = new Date(+now + 60_000)
    await publishTrim(later, 'second', 11)
    await queueBriefOrders(later, async calls => {
      await publishTrim(new Date(+later + 60_000), 'corrected', 12)
      return trimFacts(calls)
    })
    expect(await db.select().from(orderProposals)).toMatchObject([{ rationale: 'corrected' }])
    expect(await db.select().from(adviceCalls)).toMatchObject([{ briefId, reason: 'first', priceAtCall: 10, createdAt: now }])
  })

  it('refreshes only the reason of an edited pending order, atomically with a leased repeat', async () => {
    await publishTrim(now, 'first', 10)
    await queueBriefOrders(now, trimFacts)
    const [edited] = await db.update(orderProposals).set({ qty: 3, price: '12.5' }).returning()
    const recorded = await openCalls()
    const later = new Date(+now + 60_000)
    const repeat = await claimAt(later)
    const trim = { ...call, action: 'trim' as const, reason: 'corrected' }
    const content = { ...result.content, calls: [{ ...trim, sourceIds: [] }] }
    const publish = async (tx: Parameters<typeof recordCalls>[0]) => {
      await recordCalls(tx, repeat.id, [trim], later)
    }
    const reclaimed = (await claimBrief(repeat.leaseUntil!))!
    expect(await finishBrief(repeat, { ...result, content }, publish, repeat.leaseUntil!)).toBe(false)
    expect(await db.select().from(orderProposals)).toEqual([edited])
    await expect(finishBrief(reclaimed, { ...result, content }, async tx => {
      await publish(tx)
      throw new Error('rollback')
    }, repeat.leaseUntil!)).rejects.toThrow('rollback')
    expect(await db.select().from(orderProposals)).toEqual([edited])
    expect(await finishBrief(reclaimed, { ...result, content }, publish, repeat.leaseUntil!)).toBe(true)
    expect(await db.select().from(orderProposals)).toEqual([{ ...edited, rationale: 'corrected' }])
    expect(await openCalls()).toEqual(recorded)
  })

  it.each(['submitting', 'submitted', 'rejected', 'expired', 'failed', 'pending'])('leaves a %s order alone once claimed, decided or past expiry', async status => {
    await publishTrim(now, 'first', 10)
    await queueBriefOrders(now, trimFacts)
    const later = new Date(+now + 60_000)
    const [order] = await db.update(orderProposals).set(status === 'pending' ? { expiresAt: later } : { status }).returning()
    await publishTrim(later, 'corrected', 11)
    expect(await db.select().from(orderProposals)).toEqual([order])
  })

  it.each([
    ['submitted', 'approved'], ['rejected', 'rejected'], ['expired', 'ignored'],
  ])('recovers after commit, queues once across retries and sweeps %s repeatedly', async (status, response) => {
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    await finishBrief(brief, await saleResult(), async tx => {
      await recordCalls(tx, brief.id, [{ ...call, action: 'trim' }], now)
    }, now)
    await Promise.all([queueBriefOrders(now, trimFacts), queueBriefOrders(now, trimFacts)])
    const proposals = await db.select().from(orderProposals)
    expect(proposals).toHaveLength(1)
    expect(proposals[0]).toMatchObject({ decisionId: expect.any(String), qty: 10, source: 'brief', status: 'pending' })
    expect(await openCalls()).toMatchObject([{ proposalId: proposals[0]!.id, qty: 10, ownerResponse: null }])
    await db.update(orderProposals).set(status === 'expired' ? { expiresAt: new Date(0) } : { status })
    await sweepResponses()
    await sweepResponses()
    await queueBriefOrders(now, trimFacts)
    expect(await openCalls()).toMatchObject([{ ownerResponse: response }])
    expect(await db.select().from(orderProposals)).toHaveLength(1)
  })

  it('prevents the debate tee from using its fixed notional for a brief-started decision', async () => {
    const [owner] = await db.insert(users).values({ name: 'owner' }).returning()
    const common = { userId: owner!.id, tradeDate: slot.localDate, symbol: call.symbol }
    const [run] = await db.insert(agentRuns).values({ ...common, config: {}, origin: 'brief', status: 'running' }).returning()
    const [decision] = await db.insert(agentDecisions).values({
      ...common, runId: run!.id, rating: 'buy', rationale: 'test',
    }).returning()
    const fromTee = () => createProposal({
      source: 'debate', decisionId: decision!.id, symbol: call.symbol, side: 'BUY', qty: 10, price: 10,
      trdEnv: 'SIMULATE', accId: null,
    }, drizzleProposalStore())
    await expect(fromTee()).rejects.toThrow(/brief/)
    expect(await db.select().from(orderProposals)).toEqual([])
    await db.update(agentRuns).set({ status: 'complete', finishedAt: now })
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    await finishBrief(brief, backed(run!.id), async tx => {
      await recordCalls(tx, brief.id, [call], now)
    }, now)
    await queueBriefOrders(now, async calls => calls.map(call => ({
      call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: 'paper',
      held: 0, lot: 1, price: 10, fx: 1, cash: 50, planned: 3, budget: { limit: 500, currency: 'USD', since: monthStart },
    })))
    expect(await fromTee()).toMatchObject({ source: 'brief', qty: 3 })
    expect(await db.select().from(orderProposals)).toHaveLength(1)
  })

  it('commits the notification with the brief, once, and never for a lost lease', async () => {
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    expect(await finishBrief(brief, result, async () => {}, brief.leaseUntil!)).toBe(false)
    expect(await db.select().from(notifications)).toEqual([])
    expect(await finishBrief(brief, result, async () => {}, now)).toBe(true)
    expect(await finishBrief(brief, result, async () => {}, now)).toBe(false)
    expect(await db.select().from(notifications)).toMatchObject([
      { kind: 'brief', dedupeKey: `brief:${brief.id}`, subject: 'US open: Test', status: 'pending', url: `/briefs/${brief.id}` },
    ])
  })

  it('publishes nothing when the notification cannot be written, and no notification when publishing fails', async () => {
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    const publish = async (tx: Parameters<typeof recordCalls>[0]) => {
      await recordCalls(tx, brief.id, [call])
    }
    await pool.query(`alter table notifications add constraint no_briefs check (kind <> 'brief')`)
    try {
      await expect(finishBrief(brief, result, publish, now)).rejects.toMatchObject({ cause: { constraint: 'no_briefs' } })
    } finally {
      await pool.query('alter table notifications drop constraint no_briefs')
    }
    expect(await getBrief(brief.id)).toMatchObject({ status: 'running', content: null })
    expect(await db.select().from(adviceCalls)).toEqual([])
    await expect(finishBrief(brief, result, async () => { throw new Error('crash') }, now)).rejects.toThrow('crash')
    expect(await db.select().from(notifications)).toEqual([])
    expect(await finishBrief(brief, result, publish, now)).toBe(true)
    expect(await db.select().from(notifications)).toHaveLength(1)
  })

  it('does not notify for skipped or failed briefs', async () => {
    await planBriefs({ due: [slot, { ...slot, slotKey: 'other' }], expired: [] }, now)
    await skipBrief((await claimBrief(now))!, 'holiday', now)
    await failBrief((await claimBrief(now))!, 'first', now)
    await failBrief((await claimBrief(now))!, 'second', now)
    expect(await db.select().from(notifications)).toEqual([])
  })

  it('adds one run-now brief under concurrent clicks and leaves the scheduled slot free', async () => {
    const asked = await Promise.all(Array.from({ length: 5 }, () => requestMorningBrief('Pacific/Auckland', now)))
    expect(asked.filter(a => a.added)).toHaveLength(1)
    expect(new Set(asked.map(a => a.id)).size).toBe(1)
    const scheduled = { ...slot, kind: 'morning' as const, market: null, localDate: '2026-03-10', slotKey: 'morning:ALL:2026-03-10', dueAt: new Date(+now + 60_000) }
    expect(await planBriefs({ due: [scheduled], expired: [] }, now)).toBe(1)
    const claimed = (await claimBrief(now))!
    expect(claimed).toMatchObject({ id: asked[0]!.id, kind: 'morning', market: null, localDate: '2026-03-10' })
    expect(await claimBrief(now)).toBeNull()
    expect(await requestMorningBrief('Pacific/Auckland', now)).toMatchObject({ added: false })
    await finishBrief(claimed, result, async () => {}, now)
    expect(await claimBrief(new Date(+now + 60_000))).toMatchObject({ slotKey: scheduled.slotKey })
  })

  it('pages briefs newest first and reports what is active, latest and failed', async () => {
    expect(await listBriefPage(1, null, now)).toEqual({ briefs: [], total: 0, kinds: [], latestId: null, active: [], failedMorning: null })
    const due = Array.from({ length: BRIEFS_PER_PAGE + 1 }, (_, i) => ({ ...slot, slotKey: `s${i}`, dueAt: new Date(+now - i * 1000) }))
    await planBriefs({ due, expired: [] }, now)
    const oldest = (await claimBrief(now))!
    await finishBrief(oldest, { ...result, content: { ...result.content, calls: [
      { ...call, sourceIds: [] }, { ...call, symbol: 'US.Y', action: 'hold', sourceIds: [] },
    ] } }, async () => {}, now)
    const first = await listBriefPage(1, null, now)
    expect(first).toMatchObject({ total: BRIEFS_PER_PAGE + 1, kinds: ['market_open'], latestId: oldest.id, failedMorning: null })
    expect(first.briefs).toHaveLength(BRIEFS_PER_PAGE)
    expect(first.briefs[0]!.dueAt).toBe(now.toISOString())
    expect(first.active[0]).toMatchObject({ status: 'pending' })
    expect((await listBriefPage(2, null, now)).briefs).toMatchObject([{ id: oldest.id, headline: 'Test', decisions: 1 }])
    expect((await listBriefPage(1, 'event', now)).briefs).toEqual([])

    const asked = await requestMorningBrief('UTC', new Date(+now - 3_600_000))
    await failBrief((await claimBrief(now))!, 'first', now)
    await failBrief((await claimBrief(now))!, 'no agent is set up', now)
    expect((await listBriefPage(1, null, now)).failedMorning).toMatchObject({ id: asked.id, error: 'no agent is set up' })
  })

  it('shows the brief that finished last when two were due together', async () => {
    await planBriefs({ due: [slot, { ...slot, slotKey: 'market_open:HK', market: 'HK' }], expired: [] }, now)
    const high = 'ffffffff-ffff-4fff-8fff-ffffffffffff', low = '00000000-0000-4000-8000-000000000000'
    const first = (await claimBrief(now))!
    await db.update(briefs).set({ id: high }).where(eq(briefs.id, first.id))
    await finishBrief({ ...first, id: high }, result, async () => {}, now)
    const second = (await claimBrief(now))!
    await db.update(briefs).set({ id: low }).where(eq(briefs.id, second.id))
    await finishBrief({ ...second, id: low }, result, async () => {}, new Date(+now + 60_000))
    expect((await listBriefPage(1, null, now)).latestId).toBe(low)
  })

  it('ignores expired mornings and reuses a manual brief after it loses its first lease', async () => {
    const morning = { ...slot, kind: 'morning' as const, market: null, slotKey: 'morning:old' }
    const open = async (at: Date) => (await listBriefPage(1, null, at)).active.map(b => b.id)
    await planBriefs({ due: [morning], expired: [] }, now)
    const [stale] = await db.select().from(briefs)
    const justBefore = new Date(+now + EXPIRY_MINUTES.morning * 60_000 - 1), expired = new Date(+justBefore + 1)
    expect(await open(justBefore)).toEqual([stale!.id])
    expect(await requestMorningBrief('UTC', justBefore)).toEqual({ id: stale!.id, added: false })
    expect(await open(expired)).toEqual([])
    const asked = await requestMorningBrief('UTC', expired)
    expect(asked.added).toBe(true)

    const running = (await claimBrief(expired))!
    expect(running.id).toBe(asked.id)
    const leased = new Date(+running.leaseUntil! - 1)
    expect(await open(leased)).toEqual([asked.id])
    expect(await requestMorningBrief('UTC', leased)).toEqual({ id: asked.id, added: false })
    expect(await open(running.leaseUntil!)).toEqual([])
    const retry = running.leaseUntil!
    expect(await requestMorningBrief('UTC', retry)).toEqual({ id: asked.id, added: false })
    expect(await open(retry)).toEqual([asked.id])
    const recovered = (await claimBrief(retry))!
    expect(recovered.id).toBe(asked.id)
    expect(await finishBrief(recovered, result, async () => {}, retry)).toBe(true)
    expect(await claimBrief(retry)).toBeNull()
  })

  it('allows a new manual brief after the last attempt loses its lease', async () => {
    await requestMorningBrief('UTC', now)
    const first = (await claimBrief(now))!
    const second = (await claimBrief(first.leaseUntil!))!
    expect((await requestMorningBrief('UTC', second.leaseUntil!)).added).toBe(true)
  })

  it('reads only the calls a brief made or that stood when it finished', async () => {
    const ids: string[] = []
    for (let i = 0; i < 8; i++) {
      const at = new Date(+now + i * 60_000)
      await planBriefs({ due: [{ ...slot, slotKey: `s${i}`, dueAt: at }], expired: [] }, at)
      const brief = (await claimBrief(at))!
      const action = i % 2 ? 'sell' as const : 'buy' as const
      await finishBrief(brief, { ...result, content: { ...result.content, calls: [{ ...call, action, sourceIds: [] }] } },
        async (tx) => { await recordCalls(tx, brief.id, [{ ...call, action, priceAtCall: i }], at) }, at)
      ids.push(brief.id)
    }
    const query = vi.spyOn(pool, 'query')
    try {
      expect((await getBriefDetail(ids[3]!))!.calls).toMatchObject([{ action: 'sell', priceAtCall: 3, standingSince: null }])
      const at = query.mock.calls.findIndex(([q]) => JSON.stringify(q).includes('order_proposals'))
      expect(at).toBeGreaterThan(-1)
      const read = await (query.mock.results[at]!.value as unknown as Promise<{ rows: unknown[] }>)
      expect(read.rows).toHaveLength(1)
    } finally {
      query.mockRestore()
    }
  })

  it('keeps the answer visible to polling even after the linked proposal is gone', async () => {
    const id = await publishTrim(now, 'first', 10)
    await queueBriefOrders(now, trimFacts)
    await db.update(orderProposals).set({ status: 'rejected' })
    await sweepResponses()
    await db.delete(orderProposals)
    expect((await getBriefDetail(id))!.calls).toMatchObject([{ proposal: null, ownerResponse: 'rejected' }])
  })

  it('joins calls with their price, proposal and grades, including a call that still stands', async () => {
    await planBriefs({ due: [slot], expired: [] }, now)
    const content = { ...result.content, calls: [{ ...call, sourceIds: [] }, { ...call, symbol: 'US.Z', action: 'no_view' as const, sourceIds: [] }] }
    const brief = (await claimBrief(now))!
    await finishBrief(brief, { ...result, content }, async (tx) => {
      await recordCalls(tx, brief.id, [{ ...call, priceAtCall: 12.5, currency: 'USD', qty: 4 }], now)
    }, now)
    const proposal = await createProposal({
      source: 'brief', symbol: call.symbol, side: 'BUY', qty: 4, price: 12, trdEnv: 'SIMULATE', accId: null,
    }, drizzleProposalStore())
    const [row] = await db.update(adviceCalls).set({ proposalId: proposal.id }).returning()
    await db.insert(adviceGrades).values({
      callId: row!.id, horizon: 126, gradedOn: '2026-09-09', symbolReturnPct: 10, benchmarkReturnPct: 2, outcome: 'right', entryPrice: 12.5,
    })
    const detail = (await getBriefDetail(brief.id))!
    expect(detail.calls).toMatchObject([
      { symbol: 'US.X', priceAtCall: 12.5, currency: 'USD', standingSince: null, proposal: { status: 'pending', side: 'BUY', qty: 4 }, grades: [{ horizon: 126, outcome: 'right' }] },
      { symbol: 'US.Z', priceAtCall: null, proposal: null, grades: [] },
    ])
    await db.update(orderProposals).set({ status: 'failed', error: 'check Active before retrying' })
    expect((await getBriefDetail(brief.id))!.calls[0]!.proposal).toMatchObject({ status: 'failed', error: 'check Active before retrying' })
    await db.update(orderProposals).set({ status: 'pending', error: null })
    const tomorrow = new Date(Date.now() + 25 * 3_600_000)
    expect((await getBriefDetail(brief.id, tomorrow))!.calls[0]!.proposal!.status).toBe('expired')

    const later = new Date(+now + 60_000)
    await planBriefs({ due: [{ ...slot, slotKey: 'next', dueAt: later }], expired: [] }, later)
    const next = (await claimBrief(later))!
    await finishBrief(next, { ...result, content }, async (tx) => {
      await recordCalls(tx, next.id, [call], later)
    }, later)
    expect((await getBriefDetail(next.id))!.calls[0]).toMatchObject({ priceAtCall: 12.5, standingSince: now.toISOString() })
    expect(await getBriefDetail(randomUUID())).toBeNull()

    expect(await getScorecardView(later)).toMatchObject({
      total: 1, right: 1, ratePct: null, waiting: 0, nextVerdictAt: null, worth: [{ currency: 'USD', value: 5, calls: 1 }],
    })
    await db.delete(adviceGrades)
    expect(await getScorecardView(later)).toMatchObject({ total: 0, waiting: 1, nextVerdictAt: '2026-09-08T13:50:00.000Z', worth: [] })
  })

  it.each(['enabled', 'queueOrders'])('expires pending advice without recording ignored when %s is off', async flag => {
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    await finishBrief(brief, await saleResult(), async tx => {
      await recordCalls(tx, brief.id, [{ ...call, action: 'sell' }], now)
    }, now)
    await queueBriefOrders(now, async calls => calls.map(call => ({
      call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: 'paper',
      held: 2, sellable: 2, lot: 1, price: 10, fx: 1, cash: null, planned: null,
    })))
    await db.insert(appSettings).values({ key: 'briefs', value: { [flag]: false } })
    await sweepResponses()
    await sweepResponses()
    expect(await db.select().from(orderProposals)).toMatchObject([{ status: 'expired', decisionReason: expect.stringMatching(/off/) }])
    expect(await openCalls()).toMatchObject([{ ownerResponse: null }])
  })

  it('keeps the existing proposal when a different debate arrives on the opposite side', async () => {
    const input = { symbol: call.symbol, qty: 10, price: 10, trdEnv: 'SIMULATE' as const, accId: 'paper' }
    await createProposal({ ...input, source: 'brief', side: 'SELL' }, drizzleProposalStore())
    await expect(createProposal({ ...input, source: 'debate', side: 'BUY' }, drizzleProposalStore())).rejects.toThrow(/pending/)
    expect(await db.select().from(orderProposals)).toMatchObject([{ source: 'brief' }])
  })

  it('rechecks opposite-side orders under the lock', async () => {
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    await finishBrief(brief, await saleResult(), async tx => {
      await recordCalls(tx, brief.id, [{ ...call, action: 'sell' }], now)
    }, now)
    await queueBriefOrders(now, async calls => {
      await createProposal({
        source: 'debate', symbol: call.symbol, side: 'BUY', qty: 1, price: 10, trdEnv: 'SIMULATE', accId: 'paper',
      }, drizzleProposalStore())
      return calls.map(call => ({
        call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: 'paper',
        held: 2, sellable: 2, lot: 1, price: 10, fx: 1, cash: null, planned: null,
      }))
    })
    expect(await db.select().from(orderProposals)).toMatchObject([{ source: 'debate' }])
    expect(await db.select().from(appSettings)).toEqual([])
  })

  it('accounts for competing pending and partially filled buys between pricing and insertion', async () => {
    const [owner] = await db.insert(users).values({ name: 'owner' }).returning()
    const common = { userId: owner!.id, tradeDate: slot.localDate, symbol: call.symbol }
    const [run] = await db.insert(agentRuns).values({ ...common, config: {}, status: 'complete' }).returning()
    await db.insert(agentDecisions).values({
      ...common, runId: run!.id, rating: 'buy', rationale: 'test',
    })
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    await finishBrief(brief, backed(run!.id), async tx => {
      await recordCalls(tx, brief.id, [call], now)
    }, now)
    await queueBriefOrders(now, async calls => {
      await createProposal({
        source: 'ticket', symbol: 'US.Y', side: 'BUY', qty: 3, price: 10, trdEnv: 'SIMULATE', accId: 'paper',
      }, drizzleProposalStore())
      working.mockResolvedValueOnce({
        accounts: [], failures: [], orders: [{
          order_id: '1', code: 'US.Z', acc_id: 'paper', trd_env: 'SIMULATE', side: 'BUY', qty: 5,
          dealt_qty: 1, price: 10, status: 'SUBMITTED', created_at: now.toISOString(),
        }],
      })
      return calls.map(call => ({
        call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: 'paper',
        held: 0, lot: 1, price: 10, fx: 1, cash: 100, planned: 10, budget: { limit: 500, currency: 'USD', since: monthStart },
        }))
    })
    expect(await openCalls()).toMatchObject([{ qty: 3 }])
  })

  const draft = {
    content: { ...result.content, calls: [{ ...call, sourceIds: [] }] }, sources: [],
    calls: [{ ...call, priceAtCall: 15, currency: 'USD', benchmarkSymbol: 'SPY', benchmarkAtCall: 20, qty: null }],
  }
  const clock = () => now

  async function stageMorning(morning = draft) {
    const { id } = await requestMorningBrief('UTC', now)
    const brief = (await claimBrief(now))!
    expect(await stageBrief(brief, morning, now)).toBe(true)
    expect(await stageBrief(brief, morning, now)).toBe(false)
    return id
  }

  async function debate(status: string, finishedAt: Date | null, rating?: string, symbol = call.symbol) {
    const [owner] = await db.select().from(users)
    const userId = owner?.id ?? (await db.insert(users).values({ name: 'owner' }).returning())[0]!.id
    const common = { userId, symbol, tradeDate: slot.localDate }
    const [run] = await db.insert(agentRuns).values({ ...common, config: {}, status, finishedAt }).returning()
    if (rating) {
      await db.insert(agentDecisions).values({ ...common, runId: run!.id, rating, rationale: 'test' })
      await db.insert(agentMessages).values({ runId: run!.id, seq: 1, kind: 'decision', payload: { owner_verdict: 'add' } })
    }
    return run!.id
  }

  it('publishes at once when no research is needed, dropping weak ideas before notifying', async () => {
    const brief = await claimAt(now)
    const weak = { ...draft, content: { ...draft.content, headline: 'Buy US.X', calls: [{ ...call, confidence: 50, sourceIds: [] }] } }
    expect(await stageBrief(brief, weak, now)).toBe(true)
    expect((await getBriefDetail(brief.id))?.status).toBe('complete')
    expect(await db.select().from(briefResearch)).toEqual([])
    expect(await openCalls()).toEqual([])
    const messages = await db.select().from(notifications)
    expect(messages).toHaveLength(1)
    expect(JSON.stringify(messages)).not.toContain('Buy US.X')
  })

  it('stages early with no lease or public advice and publishes exactly once at delivery', async () => {
    const early = new Date(+now - 45 * 60000)
    await planBriefs({ due: [{ ...slot, slotKey: 'morning:ALL:2026-03-09', kind: 'morning', market: null }], expired: [] }, early)
    expect(await claimBrief(new Date(+early - 1))).toBeNull()
    const brief = (await claimBrief(early))!
    const runId = await debate('complete', early, 'buy')
    await stageBrief(brief, draft, early)
    await checkBriefs('UTC', () => early)
    const detail = await getBriefDetail(brief.id, early)
    expect(detail).toMatchObject({ status: 'checking', content: null, calls: [], sources: [], checking: { total: 1, done: 1 } })
    expect(JSON.stringify(detail)).not.toContain(call.symbol)
    expect((await listBriefPage(1, null, early)).active).toMatchObject([{
      id: brief.id, checking: { total: 1, done: 1 }, startedAt: early.toISOString(), publishAt: now.toISOString(), publishBy: now.toISOString(),
    }])
    expect(await db.select().from(notifications)).toEqual([])
    expect(await db.select().from(briefs)).toMatchObject([{ leaseUntil: null }])
    expect(await requestMorningBrief('UTC', early)).toEqual({ id: brief.id, added: false })
    await Promise.all([checkBriefs('UTC', clock), checkBriefs('UTC', clock)])
    expect(await db.select().from(briefs)).toMatchObject([{ draft: null, status: 'complete', content: { research: { [call.symbol]: { runId } } } }])
    expect(await openCalls()).toMatchObject([{ ...call, priceAtCall: 15 }])
    expect(await db.select().from(notifications)).toHaveLength(1)
    expect(await db.select().from(appSettings)).toHaveLength(1)
  })

  it.each([
    ['MY.1066', '1066.KL'], ['HK.00700', '0700.HK'], ['SG.D05', 'D05.SI'],
    ['JP.7203', '7203.T'], ['AU.BHP', 'BHP.AX'], ['CA.SHOP', 'SHOP.TO'],
  ])('uses the latest decision and owner verdict across spellings of %s', async (symbol, resolved) => {
    await stageMorning({
      ...draft, content: { ...draft.content, calls: [{ ...draft.content.calls[0]!, symbol }] },
      calls: [{ ...draft.calls[0]!, symbol }],
    })
    await debate('complete', new Date(+now - 1000), 'hold', symbol)
    const runId = await debate('complete', now, 'buy', resolved)
    expect(await liveSources().debate(symbol)).toMatchObject({ runId, rating: 'buy', ownerVerdict: 'add' })
    await checkBriefs('UTC', clock, vi.fn())
    expect(await db.select().from(briefs)).toMatchObject([{
      status: 'complete', content: { research: { [symbol]: { runId, rating: 'buy', ownerVerdict: 'add' } } },
    }])
    expect(await openCalls()).toMatchObject([{ symbol }])
  })

  it('publishes a draft written so late that its own deadline is past the slot expiry', async () => {
    await stageMorning()
    await debate('complete', now, 'buy')
    const publishBy = new Date(+now + (EXPIRY_MINUTES.morning + 20) * 60_000)
    await db.update(briefs).set({ publishBy })
    await checkBriefs('UTC', () => new Date(+publishBy + 60_000), vi.fn())
    expect(await db.select().from(briefs)).toMatchObject([{ status: 'complete' }])
  })

  it.each([0, -1])('checks expiry before publishing a delayed morning draft (offset %i ms)', async offset => {
    await stageMorning()
    await debate('complete', now, 'buy')
    const at = new Date(+now + EXPIRY_MINUTES.morning * 60_000 + offset)
    await checkBriefs('UTC', () => at, vi.fn())
    const expired = offset === 0
    expect(await db.select().from(briefs)).toMatchObject([{ status: expired ? 'skipped' : 'complete', draft: null, finishedAt: at }])
    expect(await openCalls()).toHaveLength(expired ? 0 : 1)
    expect(await db.select().from(notifications)).toHaveLength(expired ? 0 : 1)
    expect(await db.select().from(appSettings)).toHaveLength(expired ? 0 : 1)
  })

  it('uses only the newest complete decision and leaves no job for a rejected call', async () => {
    await stageMorning()
    await debate('complete', new Date(+now - 1), 'buy')
    await debate('complete', now, 'hold')
    const start = vi.fn()
    await checkBriefs('UTC', clock, start)
    expect(start).not.toHaveBeenCalled()
    expect(await openCalls()).toEqual([])
    expect(await db.select().from(appSettings)).toEqual([])
    expect(await db.select().from(briefs)).toMatchObject([{ status: 'complete', content: { calls: [] } }])
  })

  it.each([true, false])('attaches a shared run without charge, including on a raced 409 (%s)', async raced => {
    const id = await stageMorning()
    let runId = raced ? null : await debate('running', null)
    const start = vi.fn(async () => {
      runId = await debate('running', null)
      throw { statusCode: 409, data: { run_id: runId } }
    })
    await checkBriefs('UTC', clock, start)
    expect(start).toHaveBeenCalledTimes(raced ? 1 : 0)
    expect(await db.select().from(briefResearch)).toMatchObject([{ runId, started: false }])
    await db.update(agentRuns).set({ status: 'cancelled', finishedAt: now })
    await checkBriefs('UTC', clock, start)
    expect((await getBriefDetail(id))?.status).toBe('complete')
    expect(start).toHaveBeenCalledTimes(raced ? 1 : 0)
    expect(await openCalls()).toEqual([])
  })

  const limit = 'Claude Code reached its plan limit; it resets at 2026-12-21T03:00:00.000Z.'

  async function hitLimit() {
    const runId = await debate('failed', now)
    await db.update(agentRuns).set({
      origin: 'brief', error: limit, startedAt: new Date(+now - 14_000), agents: { deep: 'a', fast: 'b' },
    }).where(eq(agentRuns.id, runId))
    await db.update(briefResearch).set({ started: true, runId }).where(eq(briefResearch.symbol, call.symbol))
  }

  it('publishes on a plan limit without dispatching the next symbol, even after an unrelated job edit', async () => {
    const second = { ...call, symbol: 'US.Y', sourceIds: [] }
    const id = await stageMorning({
      ...draft, content: { ...draft.content, calls: [...draft.content.calls, second] },
      calls: [...draft.calls, { ...draft.calls[0]!, symbol: second.symbol }],
    })
    await hitLimit()
    await db.insert(appSettings).values({ key: 'agent_jobs', value: { debate_deep: 'a', debate_fast: 'b', chat: 'c' }, updatedAt: now })
    const start = vi.fn()
    await checkBriefs('UTC', clock, start)
    expect(start).not.toHaveBeenCalled()
    expect((await getBriefDetail(id))?.status).toBe('complete')
    expect((await db.select().from(briefResearch)).map(r => r.error)).toEqual([
      'The plan limit was reached.', 'The plan limit was reached.',
    ])
  })

  it('refunds the last daily and morning place and retries only once across agent changes', async () => {
    const id = await stageMorning()
    await hitLimit()
    const [prior] = await db.insert(briefs).values({ ...slot, status: 'complete' }).returning()
    await db.insert(briefResearch).values([id, id, prior!.id, prior!.id].map((briefId, i) => ({
      briefId, symbol: 'US.B' + i, started: true, createdAt: now,
    })))
    await db.insert(appSettings).values({ key: 'agent_jobs', value: { debate_deep: 'c', debate_fast: 'b' }, updatedAt: now })
    const dispatch = vi.fn(async () => new Response(JSON.stringify({ type: 'error', message: limit })))
    vi.stubGlobal('fetch', dispatch)
    try {
      await checkBriefs('UTC', clock)
      expect(dispatch).toHaveBeenCalledOnce()
      await vi.waitFor(async () => {
        expect(await db.select().from(agentRuns)).toMatchObject([{ status: 'failed' }, { status: 'failed' }])
      })
      await db.update(agentRuns).set({ startedAt: now, finishedAt: now })
      await db.update(appSettings).set({ value: { debate_deep: 'c', debate_fast: 'd' }, updatedAt: new Date(+now + 1000) })
      await checkBriefs('UTC', () => new Date(+now + 2000))
      expect(dispatch).toHaveBeenCalledOnce()
      expect((await getBriefDetail(id))?.status).toBe('complete')
      expect(await db.select().from(briefResearch).where(eq(briefResearch.symbol, call.symbol)))
        .toMatchObject([{ error: 'The plan limit was reached.' }])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('commits the run link and last daily place before dispatch, even across concurrent ticks', async () => {
    const id = await stageMorning()
    await db.insert(users).values({ name: 'owner' })
    const [prior] = await db.insert(briefs).values({ ...slot, status: 'complete' }).returning()
    const zone = 'Asia/Kuala_Lumpur'
    await db.insert(briefResearch).values(Array.from({ length: 5 }, (_, i) => ({
      briefId: prior!.id, symbol: 'US.B' + i, started: true,
      createdAt: new Date(i === 0 ? '2026-03-08T15:59Z' : '2026-03-08T16:00Z'),
    })))
    const dispatch = vi.fn(async () => {
      const [linked] = await db.select().from(briefResearch).where(eq(briefResearch.briefId, id))
      return linked
    })
    vi.stubGlobal('fetch', async () => {
      await dispatch()
      return new Response(null, { status: 502 })
    })
    try {
      await Promise.all([checkBriefs(zone, clock), checkBriefs(zone, clock)])
      await checkBriefs(zone, clock)
      expect(dispatch).toHaveBeenCalledOnce()
      const [run] = await db.select().from(agentRuns)
      expect(run).toMatchObject({ origin: 'brief', status: 'failed' })
      expect(await dispatch.mock.results[0]!.value).toMatchObject({ runId: run!.id, started: true, createdAt: now })
      expect((await getBriefDetail(id))?.status).toBe('complete')
      const later = new Date(+now + 60000)
      await requestMorningBrief(zone, later)
      await stageBrief((await claimBrief(later))!, draft, later)
      await checkBriefs(zone, () => later)
      expect(dispatch).toHaveBeenCalledOnce()
      expect(await db.select().from(notifications)).toHaveLength(2)
      expect(await openCalls()).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not reach past a newer run without a decision or accept a late finish after restart', async () => {
    await stageMorning()
    await debate('complete', new Date(+now - 1000), 'buy')
    await debate('complete', now)
    const deadline = new Date(+now + 2700000)
    await checkBriefs('UTC', () => deadline, vi.fn())
    expect(await openCalls()).toEqual([])
    const later = new Date(+deadline + 60000)
    await requestMorningBrief('UTC', later)
    await stageBrief((await claimBrief(later))!, draft, later)
    const late = new Date(+later + 2700001)
    await debate('complete', late, 'buy')
    await checkBriefs('UTC', () => late, vi.fn())
    expect(await openCalls()).toEqual([])
    expect(await db.select().from(notifications)).toHaveLength(2)
  })

  it('skips legacy jobs that lack published research', async () => {
    const brief = await claimAt(now)
    await finishBrief(brief, result, async tx => {
      await recordCalls(tx, brief.id, [call], now)
    }, now)
    const load = vi.fn()
    await queueBriefOrders(now, load)
    expect(load).not.toHaveBeenCalled()
    expect(await db.select().from(appSettings)).toEqual([])
  })

  it('never restarts a lost reservation or cancels an overdue shared run', async () => {
    const id = await stageMorning()
    await db.update(briefResearch).set({ started: true })
    const start = vi.fn()
    await checkBriefs('UTC', clock, start)
    expect((await getBriefDetail(id))?.status).toBe('complete')
    const later = new Date(+now + 60000)
    await requestMorningBrief('UTC', later)
    await stageBrief((await claimBrief(later))!, draft, later)
    await debate('running', null)
    await checkBriefs('UTC', () => later, start)
    await checkBriefs('UTC', () => new Date(+later + 2700000), start)
    expect(start).not.toHaveBeenCalled()
    expect(await db.select().from(agentRuns)).toMatchObject([{ status: 'running' }])
    expect(await db.select().from(notifications)).toHaveLength(2)
    expect(await openCalls()).toEqual([])
  })
})
