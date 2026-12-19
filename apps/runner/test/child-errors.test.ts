import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CodexRpc } from '../src/engines/codex-rpc.js'
import { runCodex } from '../src/engines/codex.js'
import { claudeOptions, runClaude } from '../src/engines/claude.js'
import type { TurnRequest } from '../src/protocol.js'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), spawn,
}))

function child() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: vi.fn(),
  })
}

let proc: ReturnType<typeof child>
const req: TurnRequest = { engine: 'codex', model: 'test', system: '', transcript: 'hi', tools: [], webSearch: false }

beforeEach(() => {
  vi.stubEnv('CODEX_HOME', process.cwd())
  proc = child()
  spawn.mockReturnValue(proc)
})

afterEach(() => { vi.unstubAllEnvs() })

it.each(['stdin', 'stdout', 'stderr', 'child'] as const)('contains a %s error, including late repeats', async (source) => {
  const rpc = new CodexRpc({}, '.')
  const pending = Promise.allSettled([rpc.call('one', {}), rpc.call('two', {})])
  const emitter = source === 'child' ? proc : proc[source]
  const failure = new Error('broken pipe')
  emitter.emit('error', failure)
  emitter.emit('error', new Error('late'))
  rpc.kill()
  expect(await pending).toEqual(Array(2).fill({ status: 'rejected', reason: failure }))
  await expect(rpc.call('late', {})).rejects.toBe(failure)
  await expect(rpc.exited).resolves.toBeNull()
  expect(proc.kill).toHaveBeenCalledTimes(1)
})

it.each(['unwritable', 'throws', 'eof', 'exit', 'kill'])('settles RPCs on %s', async (mode) => {
  const rpc = new CodexRpc({}, '.')
  const waiting = rpc.call('one', {}).catch(err => err)
  if (mode === 'unwritable') proc.stdin.end()
  if (mode === 'throws') vi.spyOn(proc.stdin, 'write').mockImplementation(() => { throw new Error('EPIPE') })
  if (mode === 'eof') proc.stdout.end()
  if (mode === 'exit') proc.emit('exit', 1)
  if (mode === 'kill') rpc.kill()
  await expect(rpc.call('two', {})).rejects.toThrow()
  expect(await waiting).toBeInstanceOf(Error)
  rpc.kill()
  expect(proc.kill).toHaveBeenCalledTimes(mode === 'exit' ? 0 : 1)
})

it.each(['completed', 'broken'])('does not interrupt a %s turn on cleanup', async (mode) => {
  const controller = new AbortController()
  const emit = vi.fn()
  const methods: string[] = []
  proc.stdin.on('data', (data) => {
    const { id, method } = JSON.parse(data.toString())
    methods.push(method)
    if (!id) return
    proc.stdout.write(JSON.stringify({ id, result: { thread: { id: 't' }, turn: { id: 'r' } } }) + '\n')
    if (method !== 'turn/start') return
    if (mode === 'broken') proc.stdin.emit('error', new Error('EPIPE'))
    else proc.stdout.write(JSON.stringify({ method: 'turn/completed', params: { turn: { status: 'completed' } } }) + '\n')
  })
  await runCodex(req, { signal: controller.signal, emit, workDir: '.', mcpUrl: null })
  controller.abort()
  expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: 'finish', outcome: expect.objectContaining({ kind: mode === 'completed' ? 'finished' : 'failed' }),
  }))
  expect(methods).not.toContain('turn/interrupt')
  expect(proc.kill).toHaveBeenCalledTimes(1)
})

it.each(['stdin', 'stdout', 'child', 'eof'] as const)('stops Claude on %s failure from spawn', (source) => {
  const controller = new AbortController()
  const options = claudeOptions(req, { workDir: '.', mcpUrl: null }, {}, controller)
  options.spawnClaudeCodeProcess!({ command: 'test', args: [], env: {}, signal: controller.signal })
  if (source === 'eof') proc.stdout.emit('end')
  else {
    const emitter = source === 'child' ? proc : proc[source]
    emitter.emit('error', new Error('broken pipe'))
  }
  expect(controller.signal.aborted).toBe(true)
})

it('ends a stalled Codex turn even when its interrupt goes unanswered', async () => {
  vi.useFakeTimers()
  try {
    const controller = new AbortController()
    const emit = vi.fn()
    proc.stdin.on('data', (data) => {
      const { id, method } = JSON.parse(data.toString())
      if (!id || method === 'turn/interrupt') return
      proc.stdout.write(JSON.stringify({ id, result: { thread: { id: 't' }, turn: { id: 'r' } } }) + '\n')
    })
    const run = runCodex(req, { signal: controller.signal, emit, workDir: '.', mcpUrl: null })
    await vi.advanceTimersByTimeAsync(1)
    controller.abort()
    await vi.advanceTimersByTimeAsync(5000)
    expect(proc.kill).toHaveBeenCalledTimes(1)
    await run
    expect(emit).toHaveBeenCalledExactlyOnceWith({ type: 'finish', outcome: { kind: 'stopped' } })
  }
  finally {
    vi.useRealTimers()
  }
})

it('propagates a Claude pipe failure through the SDK to the turn', async () => {
  vi.stubEnv('RUNNER_HOME', process.cwd())
  spawn.mockImplementationOnce(() => {
    queueMicrotask(() => {
      proc.stdin.emit('error', new Error('EPIPE'))
      proc.stdout.end()
      proc.emit('exit', 1)
    })
    return proc
  })
  const emit = vi.fn()
  await expect(runClaude({ ...req, engine: 'claude-code' }, {
    signal: new AbortController().signal, emit, workDir: '.', mcpUrl: null,
  })).rejects.toThrow('EPIPE')
  expect(emit).not.toHaveBeenCalled()
})
