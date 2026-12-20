import { createApp, toPlainHandler } from 'h3'
import { expect, it, vi } from 'vitest'
import handler from '../../server/api/internal/llm-config.get'

const getAgent = vi.hoisted(() => vi.fn(async () => { throw new Error('invalid UUID') }))
vi.mock('../../db/client', () => ({ getDb: () => ({}) }))
vi.mock('../../server/lib/agents', () => ({
  getJobAssignments: async () => null, ensureAgentsMigrated: async () => {}, getAgent,
}))

it('returns 409 without querying an empty agent id after migration finds no selection', async () => {
  const token = 'test-bearer-0123456789abcdef0123456789'
  vi.stubEnv('INTERNAL_BEARER', token)
  const response = await toPlainHandler(createApp().use(handler))({
    method: 'GET', path: '/', headers: { authorization: `Bearer ${token}` },
  })
  expect(response.status).toBe(409)
  expect(getAgent).not.toHaveBeenCalled()
})
