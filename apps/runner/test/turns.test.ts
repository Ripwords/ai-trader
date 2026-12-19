import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TurnRegistry } from '../src/turns.js'
import type { TurnRequest } from '../src/protocol.js'

const req: TurnRequest = { engine: 'codex', model: 'test', system: '', transcript: 'hi', tools: [], webSearch: false }
const minute = 60_000

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('restarts the debate idle deadline on events and frees the slot after ten silent minutes', async () => {
  const registry = new TurnRegistry(1)
  const signal = new AbortController().signal
  const turn = (await registry.create(req, 'debate', signal))!
  const stream = turn.segment()
  const event = stream.next()
  await vi.advanceTimersByTimeAsync(9 * minute)
  const tool = turn.callTool('read', {})
  const call = (await event).value
  if (call?.type !== 'tool-call') throw new Error('expected a tool call')
  turn.resolve([{ callId: call.callId, output: 'ok' }])
  await tool
  const next = stream.next()
  await vi.advanceTimersByTimeAsync(10 * minute - 1)
  expect(turn.isDone).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(turn.abort.signal.aborted).toBe(true)
  expect((await next).value).toMatchObject({ type: 'finish', outcome: { kind: 'failed', message: expect.stringContaining('10 minutes') } })
  expect(registry.get(turn.id)).toBeUndefined()
})

it('keeps a chat approval open for more than an hour', async () => {
  const registry = new TurnRegistry(1)
  const turn = (await registry.create(req, 'chat', new AbortController().signal))!
  const tool = turn.callTool('approve', {})
  const stream = turn.segment()
  await stream.next()
  const paused = stream.next()
  await vi.advanceTimersByTimeAsync(150)
  expect((await paused).value?.type).toBe('paused')
  await stream.next()
  await vi.advanceTimersByTimeAsync(65 * minute)
  expect(turn.isDone).toBe(false)
  turn.cancel()
  await tool
})

it('removes a disconnected runner waiter while the slot is still busy', async () => {
  const registry = new TurnRegistry(1)
  const first = (await registry.create(req, 'debate', new AbortController().signal))!
  const gone = new AbortController()
  const waiting = registry.create(req, 'debate', gone.signal)
  gone.abort()
  await Promise.resolve()
  const result = await Promise.race([waiting, Promise.resolve('still waiting')])
  expect(result).toBeNull()
  first.cancel()
})
