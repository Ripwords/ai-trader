import type { LanguageModelV2, LanguageModelV2CallOptions, LanguageModelV2StreamPart } from '@ai-sdk/provider'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { withBackup, type BackupState } from '../../server/llm/backup-model'
import { AgentUnavailableError } from '../../server/llm/runner-client'
import { withSpendLimit } from '../../server/llm/spend-limit'
import { aiSpendingSchema } from '../../types/ai-spending'
import { createFakeDb } from './support/fake-db'

let fake = createFakeDb()
vi.mock('../../db/client', () => ({ getDb: () => fake.db }))
const { getAiSpendingSettings } = await import('../../server/lib/ai-spending')

const PROMPT: LanguageModelV2CallOptions = { prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
// 1M output tokens on deepseek-flash cost $1.20 at the peak rate.
const SPEC = 'deepseek/deepseek-flash'
const usage = { inputTokens: 0, outputTokens: 1_000_000, totalTokens: 1_000_000 }

function fakeModel(calls: string[] = [], name = 'primary'): LanguageModelV2 {
  return {
    specificationVersion: 'v2', provider: name, modelId: 'm', supportedUrls: {},
    doGenerate: async () => { calls.push(name); return { content: [{ type: 'text', text: name }], finishReason: 'stop', usage, warnings: [] } },
    doStream: async () => {
      calls.push(name)
      const parts: LanguageModelV2StreamPart[] = [{ type: 'finish', finishReason: 'stop', usage }]
      return { stream: new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close() } }) }
    },
  }
}
async function drain(stream: ReadableStream<unknown>) {
  const reader = stream.getReader()
  while (!(await reader.read()).done);
}

describe('the setting', () => {
  it('is $5 until one is saved, and when the stored row is corrupt', async () => {
    fake = createFakeDb()
    expect(await getAiSpendingSettings()).toEqual({ dailyLimitUsd: 5 })
    fake = createFakeDb(t => t === 'app_settings' ? [{ value: { dailyLimitUsd: 'lots' } }] : [])
    expect(await getAiSpendingSettings()).toEqual({ dailyLimitUsd: 5 })
    fake = createFakeDb(t => t === 'app_settings' ? [{ value: { dailyLimitUsd: 0 } }] : [])
    expect(await getAiSpendingSettings()).toEqual({ dailyLimitUsd: 0 })
  })

  it('takes 0 to 1000 dollars', () => {
    expect(aiSpendingSchema.safeParse({ dailyLimitUsd: 0 }).success).toBe(true)
    expect(aiSpendingSchema.safeParse({ dailyLimitUsd: 2.5 }).success).toBe(true)
    for (const bad of [-1, 1001, Number.NaN, '5', null]) expect(aiSpendingSchema.safeParse({ dailyLimitUsd: bad }).success).toBe(false)
  })
})

describe('withSpendLimit', () => {
  let calls: string[]
  beforeEach(() => { calls = [] })

  it('lets a call through under the limit and refuses one at it, before the provider is called', async () => {
    await withSpendLimit(fakeModel(calls), SPEC, async () => ({ spentUsd: 4.99, limitUsd: 5 })).doGenerate(PROMPT)
    expect(calls).toHaveLength(1)
    const full = withSpendLimit(fakeModel(calls), SPEC, async () => ({ spentUsd: 5, limitUsd: 5 }))
    await expect(full.doGenerate(PROMPT)).rejects.toMatchObject({ reason: 'budget', message: expect.stringMatching(/\$5\.00.*Settings → models/) })
    await expect(full.doStream(PROMPT)).rejects.toBeInstanceOf(AgentUnavailableError)
    expect(calls).toHaveLength(1)
  })

  it('counts the steps of a request that nothing has recorded yet', async () => {
    const model = withSpendLimit(fakeModel(calls), SPEC, async () => ({ spentUsd: 0, limitUsd: 2 }))
    await model.doGenerate(PROMPT)
    await drain((await model.doStream(PROMPT)).stream)
    await expect(model.doStream(PROMPT)).rejects.toMatchObject({ reason: 'budget' })
    expect(calls).toHaveLength(2)
  })

  it('does not count a step twice once it is recorded', async () => {
    let recorded = 0
    const model = withSpendLimit(fakeModel(calls), SPEC, async () => ({ spentUsd: recorded, limitUsd: 2 }))
    await model.doGenerate(PROMPT)
    recorded = 1.2
    await model.doGenerate(PROMPT)
    expect(calls).toHaveLength(2)
  })

  it('charges a model with no known price at the fallback rate', async () => {
    const model = withSpendLimit(fakeModel(calls), 'openrouter/unknown', async () => ({ spentUsd: 0, limitUsd: 70 }))
    await model.doGenerate(PROMPT)
    await expect(model.doGenerate(PROMPT)).rejects.toMatchObject({ reason: 'budget' })
  })

  it('refuses when today\'s spend cannot be read', async () => {
    const model = withSpendLimit(fakeModel(calls), SPEC, async () => { throw new Error('db down') })
    await expect(model.doGenerate(PROMPT)).rejects.toThrow('db down')
    expect(calls).toHaveLength(0)
  })

  it('hands over to a backup, which can run on a plan', async () => {
    const state: BackupState = { used: false, reason: null }
    const full = withSpendLimit(fakeModel(calls), SPEC, async () => ({ spentUsd: 9, limitUsd: 5 }))
    await withBackup(full, fakeModel(calls, 'plan'), state).doGenerate(PROMPT)
    expect(calls).toEqual(['plan'])
    expect(state.used).toBe(true)
  })
})
