import { createApp, toPlainHandler } from 'h3'
import { beforeEach, expect, it, vi } from 'vitest'
import handler from '../../server/api/internal/llm-config.get'

const lib = vi.hoisted(() => ({
  getAgent: vi.fn(),
  getJobAssignments: vi.fn(),
  getAiSpendToday: vi.fn(),
}))
vi.mock('../../db/client', () => ({ getDb: () => ({}) }))
vi.mock('../../server/lib/agents', () => ({
  getJobAssignments: lib.getJobAssignments, ensureAgentsMigrated: async () => {}, getAgent: lib.getAgent,
}))
vi.mock('../../server/lib/llm-providers', () => ({ getProviderConnection: async () => ({ kind: 'deepseek', apiKey: 'k', baseUrl: null }) }))
vi.mock('../../server/lib/ai-spending', async original => ({ ...await original<object>(), getAiSpendToday: lib.getAiSpendToday }))

const agent = (id: string, engine: string) => ({ id, name: id, engine, modelId: 'm', providerId: engine === 'api' ? 'p' : null, effort: null, instructions: '', webSearch: false })
const AGENTS: Record<string, object> = { key: agent('key', 'api'), plan: agent('plan', 'codex') }

function get() {
  const token = 'test-bearer-0123456789abcdef0123456789'
  vi.stubEnv('INTERNAL_BEARER', token)
  return toPlainHandler(createApp().use(handler))({ method: 'GET', path: '/', headers: { authorization: `Bearer ${token}` } })
}

beforeEach(() => {
  vi.resetAllMocks()
  lib.getAgent.mockImplementation(async (id: string) => AGENTS[id] ?? null)
  lib.getAiSpendToday.mockResolvedValue({ spentUsd: 5, limitUsd: 5 })
})

it('returns 409 without querying an empty agent id after migration finds no selection', async () => {
  lib.getJobAssignments.mockResolvedValue(null)
  expect((await get()).status).toBe(409)
  expect(lib.getAgent).not.toHaveBeenCalled()
})

it.each([['key', 'plan'], ['plan', 'key']])('refuses a debate with an API agent at the daily limit (%s, %s)', async (debate_deep, debate_fast) => {
  lib.getJobAssignments.mockResolvedValue({ debate_deep, debate_fast })
  const res = await get()
  expect(res.status).toBe(409)
  expect(JSON.parse(String(res.body))).toMatchObject({ statusMessage: 'daily_limit_reached', data: { code: 'daily_limit_reached' } })
})

it('allows an API debate under the limit, and a plan debate at any spend', async () => {
  lib.getJobAssignments.mockResolvedValue({ debate_deep: 'plan', debate_fast: 'plan' })
  expect((await get()).status).toBe(200)
  lib.getJobAssignments.mockResolvedValue({ debate_deep: 'key', debate_fast: 'key' })
  lib.getAiSpendToday.mockResolvedValue({ spentUsd: 4.9, limitUsd: 5 })
  expect((await get()).status).toBe(200)
})
