import type { LanguageModelV2CallOptions, LanguageModelV2Prompt, LanguageModelV2StreamPart } from '@ai-sdk/provider'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunnerEvent } from '../../server/llm/runner-client'

const runner = vi.hoisted(() => ({ startTurn: vi.fn(), resumeTurn: vi.fn(), cancelTurn: vi.fn() }))
vi.mock('../../server/llm/runner-client', async original => ({ ...await original<object>(), ...runner }))
const { RunnerLanguageModel } = await import('../../server/llm/runner-model')

async function* events(...list: RunnerEvent[]) { yield* list }
const model = () => new RunnerLanguageModel({ engine: 'claude-code', modelId: 'm', effort: null, instructions: '', webSearch: false, turnClass: 'debate' })
const ask: LanguageModelV2Prompt = [{ role: 'user', content: [{ type: 'text', text: 'go' }] }]
const JSON_CALL: LanguageModelV2CallOptions = { prompt: ask, responseFormat: { type: 'json', schema: { type: 'object' } } }
const answered: LanguageModelV2Prompt = [...ask, { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'x', toolName: 't', output: { type: 'text', value: 'ok' } }] }]
const finish = (output?: unknown): RunnerEvent => ({ type: 'finish', outcome: { kind: 'finished' }, ...(output === undefined ? {} : { output }) })

async function partsOf(stream: ReadableStream<LanguageModelV2StreamPart>) {
  const parts: LanguageModelV2StreamPart[] = []
  for await (const p of stream as unknown as AsyncIterable<LanguageModelV2StreamPart>) parts.push(p)
  return parts
}

beforeEach(() => { for (const f of Object.values(runner)) f.mockReset() })

describe('a JSON request', () => {
  it('answers with the final structured output, not the text written before it', async () => {
    runner.startTurn.mockResolvedValue(events({ type: 'text-delta', delta: 'Here is the brief:' }, finish({ a: 1 })))
    expect((await model().doGenerate(JSON_CALL)).content).toEqual([{ type: 'text', text: '{"a":1}' }])
  })

  it('still answers with the text when there is no structured output', async () => {
    runner.startTurn.mockResolvedValue(events({ type: 'text-delta', delta: '{"a"' }, { type: 'text-delta', delta: ':2}' }, finish()))
    expect((await model().doGenerate(JSON_CALL)).content).toEqual([{ type: 'text', text: '{"a":2}' }])
  })
})

it('streams a chat turn as it is written, whatever comes at the end', async () => {
  runner.startTurn.mockResolvedValue(events({ type: 'text-delta', delta: 'Hel' }, { type: 'text-delta', delta: 'lo' }, finish({ a: 1 })))
  const parts = await partsOf((await model().doStream({ prompt: ask })).stream)
  expect(parts.filter(p => p.type === 'text-delta').map(p => p.delta)).toEqual(['Hel', 'lo'])
})

describe('a paused turn', () => {
  const pause = () => runner.startTurn.mockResolvedValue(events({ type: 'tool-call', callId: 'x', name: 't', input: {} }, { type: 'paused', turnId: 't1' }))

  it('is cancelled when it cannot be resumed', async () => {
    pause()
    runner.resumeTurn.mockRejectedValue(new Error('runner 500'))
    const m = model()
    await m.doGenerate({ prompt: ask })
    await expect(m.doGenerate({ prompt: answered })).rejects.toThrow('runner 500')
    expect(runner.cancelTurn).toHaveBeenCalledExactlyOnceWith('t1')
    await m.release()
    expect(runner.cancelTurn).toHaveBeenCalledTimes(1)
  })

  it('is cancelled when the connection drops before the first event', async () => {
    pause()
    runner.resumeTurn.mockResolvedValue((async function* (): AsyncGenerator<RunnerEvent> { throw new Error('reset') })())
    const m = model()
    await m.doGenerate({ prompt: ask })
    await expect(m.doGenerate({ prompt: answered })).rejects.toThrow('reset')
    expect(runner.cancelTurn).toHaveBeenCalledExactlyOnceWith('t1')
  })

  it('is left alone once it resumes', async () => {
    pause()
    runner.resumeTurn.mockResolvedValue(events({ type: 'text-delta', delta: 'done' }, finish()))
    const m = model()
    await m.doGenerate({ prompt: ask })
    await m.doGenerate({ prompt: answered })
    await m.release()
    expect(runner.cancelTurn).not.toHaveBeenCalled()
  })
})

describe('usage', () => {
  const used = (inputTokens: number, outputTokens: number): RunnerEvent => ({ type: 'usage', inputTokens, outputTokens })
  const call: RunnerEvent = { type: 'tool-call', callId: 'x', name: 't', input: {} }

  it('gives each step what its own segment used, paused or finished', async () => {
    runner.startTurn.mockResolvedValue(events(call, used(100, 10), { type: 'paused', turnId: 't1' }))
    runner.resumeTurn.mockResolvedValue(events({ type: 'text-delta', delta: 'done' }, used(150, 15), finish()))
    const m = model()
    expect((await m.doGenerate({ prompt: ask })).usage).toMatchObject({ inputTokens: 100, outputTokens: 10 })
    expect((await m.doGenerate({ prompt: answered })).usage).toMatchObject({ inputTokens: 150, outputTokens: 15 })
  })

  it('adds what a cancelled turn had not reported to the next step, once', async () => {
    runner.startTurn
      .mockResolvedValueOnce(events(call, used(100, 10), { type: 'paused', turnId: 't1' }))
      .mockResolvedValueOnce(events({ type: 'text-delta', delta: 'a' }, used(200, 20), finish()))
      .mockResolvedValueOnce(events({ type: 'text-delta', delta: 'b' }, used(300, 30), finish()))
    runner.cancelTurn.mockResolvedValue({ inputTokens: 7, outputTokens: 3 })
    const m = model()
    await m.doGenerate({ prompt: ask })
    expect((await m.doGenerate({ prompt: ask })).usage).toMatchObject({ inputTokens: 207, outputTokens: 23, totalTokens: 230 })
    expect((await m.doGenerate({ prompt: ask })).usage).toMatchObject({ inputTokens: 300, outputTokens: 30 })
  })
})

it('reads the unreported usage from the answer to a cancellation, and null from a runner that sends none', async () => {
  const { cancelTurn } = await vi.importActual<typeof import('../../server/llm/runner-client')>('../../server/llm/runner-client')
  vi.stubEnv('RUNNER_URL', 'http://runner')
  vi.stubEnv('RUNNER_SECRET', 'x')
  const answer = vi.fn()
  vi.stubGlobal('fetch', answer)
  try {
    answer.mockResolvedValueOnce(Response.json({ ok: true, usage: { type: 'usage', inputTokens: 7, outputTokens: 3 } }))
    expect(await cancelTurn('t1')).toMatchObject({ inputTokens: 7, outputTokens: 3 })
    answer.mockResolvedValueOnce(Response.json({ ok: true }))
    expect(await cancelTurn('t1')).toBeNull()
    answer.mockResolvedValueOnce(Response.json({ error: 'no such turn' }, { status: 404 }))
    expect(await cancelTurn('t1')).toBeNull()
    answer.mockRejectedValueOnce(new Error('down'))
    expect(await cancelTurn('t1')).toBeNull()
  }
  finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})
