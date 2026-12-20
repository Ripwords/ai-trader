import { expect, it, vi } from 'vitest'
import { checkBriefs } from '../../server/lib/briefs/checks'
import { briefContent } from './support/brief-fixtures'
import { createFakeDb } from './support/fake-db'

let fake = createFakeDb()
vi.mock('../../db/client', () => ({ getDb: () => fake.db }))
vi.mock('../../server/db/repo', () => ({ getOwnerId: async () => 'owner' }))

it.each([
  ['morning', 240], ['event', 60], ['market_open', 45], ['midday', 45], ['market_close', 360],
] as const)('reconciles %s drafts up to slot expiry even when the debate deadline has passed', async (kind, minutes) => {
  const now = new Date('2026-12-18T23:30Z')
  const cutoff = +now - minutes * 60_000
  const pending = [0, 1].map(offset => ({
    id: String(offset), kind, status: 'checking', dueAt: new Date(cutoff + offset),
    publishAt: new Date(cutoff + offset), publishBy: new Date(cutoff + 1_800_000),
    draft: { content: briefContent({ calls: [] }), calls: [], sources: [] },
  }))
  fake = createFakeDb(table => table === 'briefs' ? pending : [])
  const start = vi.fn()
  await checkBriefs('UTC', () => now, start)
  expect(start).not.toHaveBeenCalled()
  expect(fake.updates.map(u => [u.params[0], u.set.status, u.set.finishedAt, u.set.draft])).toEqual([
    ['0', 'skipped', now, null], ['1', 'complete', now, null],
  ])
})
