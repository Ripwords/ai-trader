import { beforeEach, expect, it, vi } from 'vitest'
import { getDb } from '../../db/client'
import {
  failBrief, getBrief, listBriefs, planBriefs, recordCalls, skipBrief, type ClaimedBrief,
} from '../../server/lib/briefs/store'
import { createFakeDb } from './support/fake-db'

let fake = createFakeDb()
vi.mock('../../db/client', () => ({ getDb: () => fake.db }))

const now = new Date('2026-03-09T13:50Z')
const brief: ClaimedBrief = {
  id: 'brief', kind: 'market_open', slotKey: 'market_open:US:2026-03-09', localDate: '2026-03-09', market: 'US',
  dueAt: now, createdAt: now, startedAt: now, finishedAt: null, leaseUntil: new Date(+now + 300_000),
  status: 'running', attempts: 1, claimGeneration: 1, draft: null, publishAt: null, publishBy: null, content: null, sources: [], trigger: null, error: null,
}
const hold = { symbol: 'US.X', action: 'hold' as const, confidence: 60, reason: 'growth', invalidation: 'loss' }

beforeEach(() => {
  fake = createFakeDb(() => [], { insertReturning: (_, values) => [{ ...values, id: 'call' }] })
})

it('leaves a single open call across hold, no_view, hold', async () => {
  const added = await getDb().transaction(tx => recordCalls(tx, brief.id, [hold, { ...hold, action: 'no_view' }, hold], now))
  expect(added).toMatchObject([{ ...hold, createdAt: now, briefId: brief.id }])
  expect(fake.updates).toEqual([])
})

it('ignores no_view for an untracked symbol and supersedes only a changed action', async () => {
  fake = createFakeDb(() => [{ ...hold, id: 'old' }], { insertReturning: (_, values) => [values] })
  const added = await getDb().transaction(tx => recordCalls(tx, brief.id, [
    { ...hold, symbol: 'US.Y', action: 'no_view' }, hold, { ...hold, action: 'sell' },
  ], now))
  expect(added).toMatchObject([{ symbol: hold.symbol, action: 'sell' }])
  expect(fake.updates).toMatchObject([{ table: 'advice_calls', set: { supersededAt: now }, params: ['old'] }])
})

it('updates only the linked proposal rationale on a repeat, even when reverting to the original reason', async () => {
  const trim = { ...hold, action: 'trim' as const }
  fake = createFakeDb(() => [{ ...trim, id: 'old', proposalId: 'order' }])
  const added = await getDb().transaction(tx => recordCalls(tx, brief.id, [trim], now))
  expect(added).toEqual([])
  expect(fake.inserts).toEqual([])
  expect(fake.updates.map(u => [u.table, u.set])).toEqual([['order_proposals', { rationale: trim.reason }]])
})

it('requeues once, fails on the second attempt and skips a holiday immediately', async () => {
  await failBrief(brief, 'first', now)
  await failBrief({ ...brief, attempts: 2 }, 'second', now)
  await skipBrief(brief, 'holiday', now)
  expect(fake.updates.map(u => u.set)).toEqual([
    { status: 'pending', error: 'first', leaseUntil: null, finishedAt: null },
    { status: 'failed', error: 'second', leaseUntil: null, finishedAt: now },
    { status: 'skipped', error: 'holiday', leaseUntil: null, finishedAt: now },
  ])
})

it('marks already expired slots skipped on insert', async () => {
  const { kind, slotKey, market, localDate, dueAt } = brief
  const slot = { kind, slotKey, market, localDate, dueAt }
  await planBriefs({ due: [], expired: [slot] }, now)
  expect(fake.inserts).toEqual([{ table: 'briefs', values: [{ ...slot, status: 'skipped', finishedAt: now }] }])
})

it('returns public views with ISO dates and null for a missing brief', async () => {
  expect(await getBrief('missing')).toBeNull()
  fake = createFakeDb(() => [{ ...brief, status: 'skipped', finishedAt: now }])
  const view = await getBrief(brief.id)
  expect(view).toMatchObject({ createdAt: now.toISOString(), finishedAt: now.toISOString(), status: 'skipped' })
  expect(view).not.toHaveProperty('leaseUntil')
  expect(await listBriefs()).toEqual([view])
})

it('withdraws only a linked pending brief proposal when a hold replaces a sale', async () => {
  const prior = { ...hold, action: 'sell', id: 'old', proposalId: 'order' }
  fake = createFakeDb(() => [prior], { insertReturning: (_, values) => [values] })
  await getDb().transaction(tx => recordCalls(tx, brief.id, [hold], now))
  const update = fake.updates.find(u => u.table === 'order_proposals')
  expect(update?.params).toEqual(['order', 'brief', 'pending'])
  expect(update?.set).toMatchObject({ status: 'expired', decidedAt: now, decisionReason: expect.stringMatching(/superseded/i) })
})

it('starts a backed call and its job when the same older advice lacked research', async () => {
  const trim = { ...hold, action: 'trim' as const }
  fake = createFakeDb(table => table === 'advice_calls' ? [{ ...trim, id: 'old', briefId: 'legacy' }] : [
    { id: 'legacy', research: null }, { id: brief.id, research: { [trim.symbol]: { runId: 'run' } } },
  ], { insertReturning: (_, values) => [{ ...values, id: 'new' }] })
  const added = await getDb().transaction(tx => recordCalls(tx, brief.id, [trim], now))
  expect(added).toMatchObject([{ id: 'new', briefId: brief.id }])
  expect(fake.inserts.at(-1)).toMatchObject({ table: 'app_settings', values: [{ key: 'brief:order:new' }] })
})
