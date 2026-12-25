import { createApp, createRouter, toPlainHandler } from 'h3'
import { expect, it, vi } from 'vitest'
import handler from '../../server/api/settings/agents/[id]/test.post'

const recordUsageSafely = vi.hoisted(() => vi.fn())
vi.mock('../../server/lib/llm-cost', () => ({ recordUsageSafely }))
vi.mock('../../server/llm/model', () => ({
  resolveAgent: async () => ({
    model: {
      specificationVersion: 'v2', provider: 'test', modelId: 'm', supportedUrls: {},
      doGenerate: async () => ({ content: [{ type: 'text', text: 'ready' }], finishReason: 'stop', usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 }, warnings: [] }),
    },
    backup: { used: false }, release: async () => {}, answered: () => ({ spec: 'mock/m', billing: 'api' }),
  }),
}))

it('records what testing an agent used', async () => {
  const app = createApp().use(createRouter().post('/agents/:id/test', handler))
  const res = await toPlainHandler(app)({ method: 'POST', path: '/agents/00000000-0000-4000-8000-000000000001/test', headers: {} })
  expect(JSON.parse(String(res.body))).toMatchObject({ ok: true })
  expect(recordUsageSafely).toHaveBeenCalledWith(expect.objectContaining({ source: 'agent-test', modelSpec: 'mock/m', billing: 'api', inputTokens: 12, outputTokens: 3 }))
})
