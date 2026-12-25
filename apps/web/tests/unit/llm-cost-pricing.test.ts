import { afterEach, describe, it, expect, vi } from 'vitest'
import { estimateCost, recordUsageSafely } from '../../server/lib/llm-cost'
import { MODEL_PRICING } from '../../server/lib/model-pricing'

const recordLlmUsage = vi.hoisted(() => vi.fn())
vi.mock('../../server/db/repo', () => ({ getOwnerId: async () => 'u1', recordLlmUsage }))

/**
 * A model missing from the table used to price at 0, so a gap read as "this
 * turn was free". deepseek/deepseek-v4-pro —
 * the model this deployment actually runs — was missing, and the v4-flash rate
 * disagreed with apps/api/app/services/agents/pricing.py. One table now backs
 * both the estimator and the /internal/pricing mirror.
 */
describe('llm cost estimation', () => {
  it('prices the deepseek models at their peak list rates', () => {
    // 1M input + 1M output: flash at 0.30 / 1.20, v4-pro at 1.32 / 3.96.
    expect(estimateCost('deepseek/deepseek-flash', 1_000_000, 1_000_000)).toBeCloseTo(1.50, 6)
    expect(estimateCost('deepseek/deepseek-v4-pro', 1_000_000, 1_000_000)).toBeCloseTo(5.28, 6)
    // The retired v4-flash name is served and billed as deepseek-flash.
    expect(estimateCost('deepseek/deepseek-v4-flash', 1_000_000, 1_000_000)).toBeCloseTo(1.50, 6)
  })

  it('prices every model in the shared table (no silent zeroes)', () => {
    for (const spec of Object.keys(MODEL_PRICING)) {
      expect(estimateCost(spec, 1_000_000, 0), `${spec} priced at 0`).toBeGreaterThan(0)
    }
  })

  it('returns null for an unpriced model rather than calling it free', () => {
    expect(estimateCost('openrouter/qwen/qwen3-32b', 1_000_000, 1_000_000)).toBeNull()
  })
})

describe('DeepSeek hours and cached input', () => {
  const M = 1_000_000
  const FLASH = 'deepseek/deepseek-flash'
  const PRO = 'deepseek/deepseek-v4-pro'
  const PEAK = new Date('2026-12-16T02:00:00Z')
  const OFF = new Date('2026-12-16T12:00:00Z')

  it('halves every rate off peak', () => {
    expect(estimateCost(FLASH, M, M, { times: [OFF] })).toBeCloseTo(0.75, 6)
    expect(estimateCost(PRO, M, M, { times: [OFF] })).toBeCloseTo(2.64, 6)
    expect(estimateCost(PRO, M, M, { times: [PEAK] })).toBeCloseTo(5.28, 6)
  })

  it.each([
    ['2026-12-16T00:59:59Z', false], ['2026-12-16T01:00:00Z', true], ['2026-12-16T03:59:59Z', true], ['2026-12-16T04:00:00Z', false],
    ['2026-12-16T05:59:59Z', false], ['2026-12-16T06:00:00Z', true], ['2026-12-16T09:59:59Z', true], ['2026-12-16T10:00:00Z', false],
    ['2026-12-19T02:00:00Z', false], ['2026-12-20T07:00:00Z', false], ['2026-12-21T02:00:00Z', true],
  ])('at %s peak is %s', (at, peak) => {
    expect(estimateCost(FLASH, M, 0, { times: [new Date(at)] })).toBeCloseTo(peak ? 0.30 : 0.15, 6)
  })

  it('charges the peak rate when a call touched a peak window at either end', () => {
    expect(estimateCost(FLASH, M, 0, { times: [OFF, PEAK] })).toBeCloseTo(0.30, 6)
  })

  it('prices cached input at the cache-hit rate, never more of it than there was input', () => {
    expect(estimateCost(FLASH, M, 0, { cachedInputTokens: 900_000 })).toBeCloseTo(0.1 * 0.30 + 0.9 * 0.006, 6)
    expect(estimateCost(PRO, M, 0, { cachedInputTokens: M, times: [OFF] })).toBeCloseTo(0.022, 6)
    expect(estimateCost(FLASH, M, 0, { cachedInputTokens: 2 * M })).toBeCloseTo(0.006, 6)
  })

  it('leaves a model without hours or a cached rate as it was', () => {
    expect(estimateCost('openai/gpt-4o', M, 0, { cachedInputTokens: M, times: [OFF] })).toBeCloseTo(2.50, 6)
  })

  describe('when recorded', () => {
    afterEach(() => { vi.useRealTimers() })
    const call = { source: 'chat', modelSpec: FLASH, inputTokens: M, outputTokens: 0 }
    const costs = () => recordLlmUsage.mock.calls.map(c => c[1].estimatedCostUsd)

    it('uses the hours a caller knows, and the full rate for one that does not say', async () => {
      vi.useFakeTimers({ now: OFF })
      await recordUsageSafely({ ...call, startedAt: OFF, cachedInputTokens: M })
      await recordUsageSafely({ ...call, startedAt: PEAK })
      await recordUsageSafely(call)
      expect(costs()).toEqual([expect.closeTo(0.003, 6), expect.closeTo(0.30, 6), expect.closeTo(0.30, 6)])
    })
  })
})
