import { randomUUID } from 'node:crypto'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { adviceCalls, agentDecisions, agentRuns, appSettings, notifications, orderProposals, users } from '../../db/schema'
import { queueBriefOrders, reserveDebate, sweepResponses, type OrderFacts } from '../../server/lib/briefs/orders'
import { createProposal, drizzleProposalStore } from '../../server/lib/order-proposals'
import { claimFilingCheck } from '../../server/lib/briefs/events'
import type { BriefContent, BriefSlot } from '../../types/briefs'
import {
  claimBrief, insertEvent, failBrief, finishBrief, getBrief, latestCompletedBrief, listBriefs, openCalls,
  planBriefs, recordCalls, renewBriefLease, skipBrief,
} from '../../server/lib/briefs/store'

const working = vi.hoisted(() => vi.fn(async (): Promise<import('../../server/lib/open-orders').OpenOrders> => ({
  orders: [], failures: [], accounts: [],
})))
vi.mock('../../server/lib/open-orders', () => ({ loadOpenOrders: working }))
vi.mock('../../server/llm/http', () => ({ getApiClient: () => ({}) }))
let db: ReturnType<typeof drizzle>
vi.mock('../../db/client', () => ({ getDb: () => db }))
const now = new Date('2026-03-09T13:50Z')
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

  it('shares the filing interval and daily debate budget across processes', async () => {
    expect((await Promise.all([claimFilingCheck(now), claimFilingCheck(now)])).filter(Boolean)).toHaveLength(1)
    expect(await claimFilingCheck(new Date(+now + 1_799_999))).toBe(false)
    expect(await claimFilingCheck(new Date(+now + 1_800_000))).toBe(true)
    const starts = await Promise.all(['a', 'b'].map(id => reserveDebate(slot.localDate, id)))
    expect(starts.filter(Boolean)).toHaveLength(1)
  })

  it.each([
    ['submitted', 'approved'], ['rejected', 'rejected'], ['expired', 'ignored'],
  ])('recovers after commit, queues once across retries and sweeps %s repeatedly', async (status, response) => {
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    await finishBrief(brief, result, async tx => {
      await recordCalls(tx, brief.id, [{ ...call, action: 'trim' }], now)
    }, now)
    const facts = async (calls: OrderFacts['call'][]): Promise<OrderFacts[]> => calls.map(call => ({
      call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: 'paper',
      held: 32, sellable: 32, lot: 1, price: 10, fx: 1, cash: null, planned: null, debate: null,
    }))
    await Promise.all([queueBriefOrders(now, facts), queueBriefOrders(now, facts)])
    const proposals = await db.select().from(orderProposals)
    expect(proposals).toHaveLength(1)
    expect(proposals[0]).toMatchObject({ qty: 10, source: 'brief', status: 'pending' })
    expect(await openCalls()).toMatchObject([{ proposalId: proposals[0]!.id, qty: 10, ownerResponse: null }])
    await db.update(orderProposals).set(status === 'expired' ? { expiresAt: new Date(0) } : { status })
    await sweepResponses()
    await sweepResponses()
    await queueBriefOrders(now, facts)
    expect(await openCalls()).toMatchObject([{ ownerResponse: response }])
    expect(await db.select().from(orderProposals)).toHaveLength(1)
  })

  it('prevents the debate tee from using its fixed notional for a brief-started decision', async () => {
    const [owner] = await db.insert(users).values({ name: 'owner' }).returning()
    const common = { userId: owner!.id, tradeDate: slot.localDate, symbol: call.symbol }
    const [run] = await db.insert(agentRuns).values({ ...common, config: {}, status: 'running' }).returning()
    const [decision] = await db.insert(agentDecisions).values({
      ...common, runId: run!.id, rating: 'buy', rationale: 'test',
    }).returning()
    await db.insert(appSettings).values([
      { key: 'brief:order:active', value: { runId: run!.id } },
      { key: `brief:debate:${slot.localDate}`, value: { runId: run!.id } },
    ])
    const fromTee = () => createProposal({
      source: 'debate', decisionId: decision!.id, symbol: call.symbol, side: 'BUY', qty: 10, price: 10,
      trdEnv: 'SIMULATE', accId: null,
    }, drizzleProposalStore())
    await expect(fromTee()).rejects.toThrow(/brief/)
    expect(await db.select().from(orderProposals)).toEqual([])
    await pool.query("delete from app_settings where key = 'brief:order:active'")
    expect(await fromTee()).toMatchObject({ source: 'debate' })
    await db.delete(orderProposals)
    await db.update(agentRuns).set({ status: 'complete', finishedAt: now })
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    await finishBrief(brief, result, async tx => {
      await recordCalls(tx, brief.id, [call], now)
    }, now)
    await queueBriefOrders(now, async calls => calls.map(call => ({
      call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: 'paper',
      held: 0, lot: 1, price: 10, fx: 1, cash: 50, planned: 3,
      debate: { decisionId: decision!.id, rating: 'buy', ownerVerdict: null, finishedAt: now },
    })))
    expect(await fromTee()).toMatchObject({ source: 'brief', qty: 3 })
    expect(await db.select().from(orderProposals)).toHaveLength(1)
  })

  it.each(['enabled', 'queueOrders'])('expires pending advice without recording ignored when %s is off', async flag => {
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    await finishBrief(brief, result, async tx => {
      await recordCalls(tx, brief.id, [{ ...call, action: 'sell' }], now)
    }, now)
    await queueBriefOrders(now, async calls => calls.map(call => ({
      call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: 'paper',
      held: 2, sellable: 2, lot: 1, price: 10, fx: 1, cash: null, planned: null, debate: null,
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

  it('rechecks opposite-side orders under the lock and prunes old debate reservations', async () => {
    await reserveDebate('2025-12-01', 'old')
    await reserveDebate('2026-03-08', 'new')
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    await finishBrief(brief, result, async tx => {
      await recordCalls(tx, brief.id, [{ ...call, action: 'sell' }], now)
    }, now)
    await queueBriefOrders(now, async calls => {
      await createProposal({
        source: 'debate', symbol: call.symbol, side: 'BUY', qty: 1, price: 10, trdEnv: 'SIMULATE', accId: 'paper',
      }, drizzleProposalStore())
      return calls.map(call => ({
        call, locked: false, pending: false, working: false, trdEnv: 'SIMULATE', accId: 'paper',
        held: 2, sellable: 2, lot: 1, price: 10, fx: 1, cash: null, planned: null, debate: null,
      }))
    })
    expect(await db.select().from(orderProposals)).toMatchObject([{ source: 'debate' }])
    expect(await db.select().from(appSettings)).toMatchObject([{ key: 'brief:debate:2026-03-08' }])
  })

  it('accounts for competing pending and partially filled buys between pricing and insertion', async () => {
    const [owner] = await db.insert(users).values({ name: 'owner' }).returning()
    const common = { userId: owner!.id, tradeDate: slot.localDate, symbol: call.symbol }
    const [run] = await db.insert(agentRuns).values({ ...common, config: {}, status: 'complete' }).returning()
    const [decision] = await db.insert(agentDecisions).values({
      ...common, runId: run!.id, rating: 'buy', rationale: 'test',
    }).returning()
    await planBriefs({ due: [slot], expired: [] }, now)
    const brief = (await claimBrief(now))!
    await finishBrief(brief, result, async tx => {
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
        held: 0, lot: 1, price: 10, fx: 1, cash: 100, planned: 10,
        debate: { decisionId: decision!.id, rating: 'buy', ownerVerdict: null, finishedAt: now },
      }))
    })
    expect(await openCalls()).toMatchObject([{ qty: 3 }])
  })
})
