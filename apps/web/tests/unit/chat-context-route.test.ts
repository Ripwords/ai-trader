import { defineEventHandler, type H3Event } from 'h3'
import { afterEach, expect, it, vi } from 'vitest'
import { estimateChatInputTokens } from '../../server/llm/chat-context'

const resolveAgent = vi.hoisted(() => vi.fn())
vi.mock('../../server/llm/model', () => ({
  resolveAgent,
  getModelInfo: () => ({ contextWindow: 128_000, outputReserve: 4_000 }),
}))
vi.mock('../../server/db/repo', () => ({ getOwnerId: async () => 'owner' }))
vi.mock('../../server/lib/chat-memory', () => ({ listMemories: async () => [] }))
vi.mock('../../server/lib/prompts/chat-runtime', () => ({ loadChatPromptInputs: async () => ({}) }))
vi.mock('../../server/llm/http', () => ({ getApiClient: () => ({}) }))
vi.mock('../../server/llm/tools', () => ({ makeTools: () => ({ market_snapshot: {}, trade_place_order: {} }) }))
vi.mock('../../server/llm/mcp', () => ({
  getGhostfolioStatus: async () => 'ok',
  getGhostfolioTools: async () => ({ ghostfolio_read: {} }),
}))

afterEach(() => vi.unstubAllGlobals())

it.each([
  { toolAccess: 'none', toolNames: [] },
  { toolAccess: 'read', toolNames: ['market_snapshot', 'ghostfolio_read'] },
  { toolAccess: 'full', toolNames: ['market_snapshot', 'trade_place_order', 'ghostfolio_read'] },
])('estimates only tools available to the resolved $toolAccess agent', async ({ toolAccess, toolNames }) => {
  vi.stubGlobal('defineEventHandler', defineEventHandler)
  vi.stubGlobal('readBody', async () => ({}))
  resolveAgent.mockResolvedValue({ agent: { toolAccess } })
  const post = (await import('../../server/api/chat-context.post')).default
  const result = await post({} as H3Event)
  const expected = estimateChatInputTokens({ system: '', modelMessages: [], toolNames })
  expect(result.breakdown.toolSchemaTokens).toBe(expected.toolSchemaTokens)
})
