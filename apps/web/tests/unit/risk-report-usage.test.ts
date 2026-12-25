import { expect, it, vi } from 'vitest'
import { NoObjectGeneratedError } from 'ai'

const generateObjectMock = vi.hoisted(() => vi.fn())
vi.mock('ai', async original => ({ ...await original<typeof import('ai')>(), generateObject: generateObjectMock }))
vi.mock('../../server/llm/model', () => ({ resolveAgent: async () => ({ model: {}, answered: () => ({ spec: 'mock/m', billing: 'api' }) }) }))
const recordUsageSafely = vi.hoisted(() => vi.fn())
vi.mock('../../server/lib/llm-cost', () => ({ recordUsageSafely }))
vi.mock('../../server/lib/prompts', () => ({ getPrompt: async () => 'system' }))

const { generateRiskReport } = await import('../../server/llm/risk-report')

it('records the cost of a report in the wrong shape, and still fails', async () => {
  const refused = new NoObjectGeneratedError({
    text: 'prose', response: { id: 'r', timestamp: new Date(0), modelId: 'm' }, finishReason: 'stop', usage: { inputTokens: 500, outputTokens: 60, totalTokens: 560 },
  })
  generateObjectMock.mockRejectedValue(refused)
  const input = { symbol: 'US.AMD', name: null, price: {}, metrics: {}, earnings: {}, news: [], chart_summary: { weekly_closes: [], earnings_dates: [] } }
  await expect(generateRiskReport(input as unknown as Parameters<typeof generateRiskReport>[0])).rejects.toBe(refused)
  expect(recordUsageSafely).toHaveBeenCalledWith(expect.objectContaining({ source: 'risk-report', inputTokens: 500, outputTokens: 60 }))
})
