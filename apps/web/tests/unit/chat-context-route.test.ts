import { defineEventHandler, type H3Event } from 'h3'
import { afterEach, expect, it, vi } from 'vitest'
import { asSchema, jsonSchema } from 'ai'
import { z } from 'zod'
import { estimateChatInputTokens } from '../../server/llm/chat-context'

const ghostfolio = {
  description: 'Read Ghostfolio. '.repeat(90),
  inputSchema: z.object({ view: z.string().describe('Advertised views. '.repeat(50)) }),
}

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
  getGhostfolioTools: async () => ({ ghostfolio_read: ghostfolio }),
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
  const expected = toolNames.reduce((total, name) => {
    if (name !== 'ghostfolio_read') return total + 160
    const inputSchema = asSchema(ghostfolio.inputSchema).jsonSchema
    return total + Math.ceil(JSON.stringify({ name, description: ghostfolio.description, inputSchema }).length / 4)
  }, 1_500)
  expect(result.breakdown.toolSchemaTokens).toBe(expected)
})

it('falls back per tool when a schema cannot be read', () => {
  const tools = {
    broken: { inputSchema: jsonSchema(() => { throw new Error('unavailable') }) },
    small: { description: 'Read', inputSchema: jsonSchema({ type: 'object' }) },
  }
  const estimate = estimateChatInputTokens({ system: '', modelMessages: [], tools })
  const small = JSON.stringify({ name: 'small', description: 'Read', inputSchema: { type: 'object' } })
  expect(estimate.toolSchemaTokens).toBe(1_500 + 160 + Math.ceil(small.length / 4))
})
