import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runClaude } from '../src/engines/claude.js'
import { runCodex } from '../src/engines/codex.js'
import { TurnRegistry, type Turn } from '../src/turns.js'
import type { EngineContext, RunEngine, TurnEvent, TurnRequest } from '../src/protocol.js'

const query = vi.hoisted(() => vi.fn())
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }))
const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn }))

const req: TurnRequest = { engine: 'codex', model: 'test', system: '', transcript: 'hi', tools: [], webSearch: false }
const usage = (inputTokens: number, outputTokens: number) => ({ type: 'usage' as const, inputTokens, outputTokens })

beforeEach(() => {
  vi.stubEnv('CODEX_HOME', process.cwd())
  vi.stubEnv('RUNNER_HOME', process.cwd())
})
afterEach(() => { vi.unstubAllEnvs() })

describe('a turn', () => {
  /** A turn whose engine is this function, with its tools called directly. */
  async function started(engine: (ctx: EngineContext, turn: Turn) => Promise<void>): Promise<Turn> {
    const turn = (await new TurnRegistry(4).create(req, 'chat', new AbortController().signal))!
    const run: RunEngine = (_, ctx) => engine(ctx, turn)
    turn.start(run, () => null)
    return turn
  }
  async function segment(turn: Turn) {
    const events: TurnEvent[] = []
    for await (const e of turn.segment()) events.push(e)
    return events
  }
  function answer(turn: Turn, events: TurnEvent[]) {
    turn.resolve(events.flatMap(e => e.type === 'tool-call' ? [{ callId: e.callId, output: 'ok' }] : []))
  }
  const spent = (events: TurnEvent[]) => events.filter(e => e.type === 'usage')

  it('reports in each segment only what that segment used, so the segments add up to the total', async () => {
    const turn = await started(async (ctx, t) => {
      ctx.emit(usage(100, 10))
      await t.callTool('a', {})
      ctx.emit(usage(250, 25))
      await t.callTool('b', {})
      ctx.emit(usage(450, 40))
      ctx.emit({ type: 'finish', outcome: { kind: 'finished' } })
    })
    const first = await segment(turn)
    expect(first.map(e => e.type)).toEqual(['tool-call', 'usage', 'paused'])
    answer(turn, first)
    const second = await segment(turn)
    answer(turn, second)
    const third = await segment(turn)
    expect(third.map(e => e.type)).toEqual(['usage', 'finish'])
    expect([first, second, third].flatMap(spent)).toEqual([usage(100, 10), usage(150, 15), usage(200, 15)])
  })

  it('counts usage that arrives after the pause in the next segment, and never goes below zero', async () => {
    const turn = await started(async (ctx, t) => {
      ctx.emit(usage(100, 10))
      const result = t.callTool('a', {})
      setTimeout(() => ctx.emit(usage(130, 30)), 250)
      await result
      ctx.emit(usage(120, 40))
      ctx.emit({ type: 'finish', outcome: { kind: 'finished' } })
    })
    const first = await segment(turn)
    await new Promise(r => setTimeout(r, 200))
    answer(turn, first)
    expect([first, await segment(turn)].flatMap(spent)).toEqual([usage(100, 10), usage(30, 30)])
  })

  it('hands over what it has not reported yet when it is cancelled, once', async () => {
    const turn = await started(async (ctx, t) => {
      ctx.emit(usage(100, 10))
      const result = t.callTool('a', {})
      setTimeout(() => ctx.emit(usage(130, 30)), 200)
      await result
    })
    await segment(turn)
    await new Promise(r => setTimeout(r, 150))
    turn.cancel()
    expect(turn.takeUsage()).toEqual(usage(30, 20))
    expect(turn.takeUsage()).toBeNull()
  })
})

it('Codex reports its running total as it goes, not only at the end', async () => {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill: vi.fn(),
  })
  spawn.mockReturnValue(proc)
  const say = (message: object) => proc.stdout.write(`${JSON.stringify(message)}\n`)
  proc.stdin.on('data', (data) => {
    const { id, method } = JSON.parse(data.toString())
    if (!id) return
    say({ id, result: { thread: { id: 't' }, turn: { id: 'r' } } })
    if (method === 'turn/start') say({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { inputTokens: 100, outputTokens: 10 } } } })
  })
  const emit = vi.fn()
  const run = runCodex(req, { signal: new AbortController().signal, emit, workDir: '.', mcpUrl: null })
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(usage(100, 10)))
  say({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { inputTokens: 250, outputTokens: 25 } } } })
  say({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
  await run
  expect(emit.mock.calls.map(c => c[0])).toEqual([usage(100, 10), usage(250, 25), { type: 'finish', outcome: { kind: 'finished' } }])
})

it('Claude Code reports its running total per model call, and the final figure replaces it', async () => {
  const stream = (event: object) => ({ type: 'stream_event', parent_tool_use_id: null, event })
  const start = (input: number, read: number, written: number) => stream({ type: 'message_start', message: { usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: written, output_tokens: 1 } } })
  const end = (output: number) => stream({ type: 'message_delta', delta: {}, usage: { output_tokens: output } })
  query.mockReturnValue((async function* () {
    yield start(10, 0, 90)
    yield end(20)
    yield start(5, 100, 45)
    yield end(30)
    yield { type: 'result', subtype: 'success', is_error: false, result: '', modelUsage: { m: { inputTokens: 25, cacheReadInputTokens: 100, cacheCreationInputTokens: 135, outputTokens: 55 } } }
  })())
  const emit = vi.fn()
  await runClaude({ ...req, engine: 'claude-code' }, { signal: new AbortController().signal, emit, workDir: '.', mcpUrl: null })
  const totals = emit.mock.calls.map(c => c[0]).filter(e => e.type === 'usage')
  expect(totals).toContainEqual(usage(100, 20))
  expect(totals).toContainEqual(usage(250, 50))
  expect(totals.at(-1)).toEqual(usage(260, 55))
})
