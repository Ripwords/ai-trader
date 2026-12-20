import { expect, it, vi } from 'vitest'
import { getRunVerdict } from '../../server/lib/agents/runs-query'
import { OWNER_VERDICT_LABEL } from '../../types/agents'
import { createFakeDb } from './support/fake-db'

const rows = vi.hoisted(() => vi.fn())
vi.mock('../../db/client', () => ({ getDb: () => createFakeDb(rows).db }))

it.each(Object.keys(OWNER_VERDICT_LABEL))('keeps the stored owner verdict %s in chat', async (owner_verdict) => {
  rows.mockImplementation((table: string) => {
    if (table === 'agent_runs') return [{ status: 'complete', symbol: 'US.X', rating: 'sell', rationale: 'Exit.' }]
    if (table === 'agent_messages') return [{ kind: 'decision', payload: { owner_verdict } }]
    return []
  })
  expect(await getRunVerdict('user', 'run')).toMatchObject({ owner_verdict })
})
