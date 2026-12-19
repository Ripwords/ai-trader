import { randomUUID } from 'node:crypto'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { adviceCalls, notifications } from '../../db/schema'
import type { BriefContent, BriefSlot } from '../../types/briefs'
import {
  claimBrief, failBrief, finishBrief, getBrief, latestCompletedBrief, listBriefs, openCalls,
  planBriefs, recordCalls, renewBriefLease, skipBrief,
} from '../../server/lib/briefs/store'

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
    await pool.query('truncate briefs, notifications cascade')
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
})
