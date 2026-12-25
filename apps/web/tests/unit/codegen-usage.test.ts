import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider'
import { beforeEach, expect, it, vi } from 'vitest'
import { AgentUnavailableError } from '../../server/llm/runner-client'

const recordUsageSafely = vi.hoisted(() => vi.fn())
vi.mock('../../server/lib/llm-cost', () => ({ recordUsageSafely }))
vi.mock('../../server/lib/prompts', () => ({ getPrompt: async () => 'system' }))
const resolved = vi.hoisted(() => ({ model: null as unknown, release: vi.fn(async () => {}), answered: () => ({ spec: 'mock/m', billing: 'api' }) }))
vi.mock('../../server/llm/model', () => ({ resolveAgent: async () => resolved }))

vi.stubGlobal('defineEventHandler', (handler: unknown) => handler)
vi.stubGlobal('readBody', async () => ({ messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] }))
const handler = (await import('../../server/api/algo/codegen.post')).default as unknown as (event: object) => Promise<Response>

const usage = { inputTokens: 100, outputTokens: 10, totalTokens: 110, cachedInputTokens: 60 }
const callsTool: LanguageModelV2StreamPart[] = [
  { type: 'tool-call', toolCallId: 'c', toolName: 'propose_config', input: '{"commission_bps":10}' },
  { type: 'finish', finishReason: 'tool-calls', usage },
]
const answers: LanguageModelV2StreamPart[] = [
  { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Done.' }, { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: 'stop', usage },
]

function scripted(steps: Array<LanguageModelV2StreamPart[] | Error>): LanguageModelV2 {
  return {
    specificationVersion: 'v2', provider: 'test', modelId: 'm', supportedUrls: {},
    doGenerate: async () => { throw new Error('not used') },
    async doStream() {
      const step = steps.shift()!
      if (step instanceof Error) throw step
      return { stream: new ReadableStream({ start(c) { for (const p of step) c.enqueue(p); c.close() } }) }
    },
  }
}

beforeEach(() => { recordUsageSafely.mockReset() })

it('records every step of a finished answer once', async () => {
  resolved.model = scripted([callsTool, answers])
  await (await handler({})).text()
  await vi.waitFor(() => expect(recordUsageSafely).toHaveBeenCalledTimes(1))
  expect(recordUsageSafely).toHaveBeenCalledWith(expect.objectContaining({ source: 'algo-codegen', inputTokens: 200, outputTokens: 20, cachedInputTokens: 120, startedAt: expect.any(Date) }))
})

it('records the steps that finished before a later one failed', async () => {
  resolved.model = scripted([callsTool, new Error('overloaded')])
  await (await handler({})).text()
  await vi.waitFor(() => expect(recordUsageSafely).toHaveBeenCalledTimes(1))
  expect(recordUsageSafely).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 100, outputTokens: 10 }))
})

it('says why when the daily limit stopped it, and keeps other errors general', async () => {
  resolved.model = scripted([new AgentUnavailableError('budget', 'The daily limit is reached.')])
  expect(await (await handler({})).text()).toContain('The daily limit is reached.')
  resolved.model = scripted([new Error('secret detail')])
  expect(await (await handler({})).text()).not.toContain('secret detail')
})
