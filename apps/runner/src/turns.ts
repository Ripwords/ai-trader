import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RunEngine, ToolResult, TurnClass, TurnEvent, TurnRequest } from './protocol.js'

/** After a tool call, wait this long for parallel calls before pausing the segment. */
const PAUSE_DEBOUNCE_MS = 150
const DEBATE_IDLE_MS = 10 * 60 * 1000
/** A paused turn nobody resumes is cancelled after this. Longer than the slowest tool (a debate). */
const IDLE_TTL_MS = 70 * 60 * 1000

type Usage = Extract<TurnEvent, { type: 'usage' }>

interface PendingCall {
  resolve: (r: { output: string; isError: boolean }) => void
}

export class Turn {
  readonly id = randomUUID()
  readonly secret = randomUUID()
  private queue: TurnEvent[] = []
  private wake: (() => void) | null = null
  private pending = new Map<string, PendingCall>()
  private done = false
  private idleTimer: NodeJS.Timeout | null = null
  readonly abort = new AbortController()
  private segmentOpen = false
  private used = { inputTokens: 0, outputTokens: 0 }
  private reported = { inputTokens: 0, outputTokens: 0 }

  constructor(readonly req: TurnRequest, readonly cls: TurnClass, private onEnd: (t: Turn) => void) {}

  private push(event: TurnEvent) {
    if (event.type === 'usage') {
      this.used = {
        inputTokens: Math.max(this.used.inputTokens, event.inputTokens),
        outputTokens: Math.max(this.used.outputTokens, event.outputTokens),
      }
    }
    else this.queue.push(event)
    this.wake?.()
  }

  /** What the turn used since this was last asked, or null. Callers add up what they are given. */
  takeUsage(): Usage | null {
    const inputTokens = this.used.inputTokens - this.reported.inputTokens
    const outputTokens = this.used.outputTokens - this.reported.outputTokens
    this.reported = this.used
    return inputTokens || outputTokens ? { type: 'usage', inputTokens, outputTokens } : null
  }

  /** Starts the engine. Its events reach whichever segment is open. */
  start(run: RunEngine, mcpUrl: (t: Turn) => string | null) {
    void (async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'turn-'))
      try {
        await run(this.req, {
          emit: e => this.push(e),
          mcpUrl: this.req.tools.length > 0 ? mcpUrl(this) : null,
          signal: this.abort.signal,
          workDir,
        })
      }
      catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.push({ type: 'finish', outcome: this.abort.signal.aborted ? { kind: 'stopped' } : { kind: 'failed', message } })
      }
      finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => {})
      }
    })()
  }

  /** Called by the MCP relay: hands the call to the caller and waits for its result. */
  callTool(name: string, input: unknown): Promise<{ output: string; isError: boolean }> {
    if (this.done) return Promise.resolve({ output: 'The turn has ended.', isError: true })
    const callId = `call_${randomUUID()}`
    return new Promise((resolve) => {
      this.pending.set(callId, { resolve })
      this.push({ type: 'tool-call', callId, name, input })
    })
  }

  /** Resolves the given calls. Unknown ids are ignored, so a retried POST is harmless. */
  resolve(results: ToolResult[]) {
    for (const r of results) {
      const p = this.pending.get(r.callId)
      if (!p) continue
      this.pending.delete(r.callId)
      p.resolve({ output: r.output, isError: r.isError === true })
    }
  }

  get isDone() { return this.done }
  get isStreaming() { return this.segmentOpen }

  /**
   * One segment: events until the turn finishes, or until every tool call so
   * far is waiting on the caller and nothing else has arrived for a moment.
   */
  async *segment(): AsyncGenerator<TurnEvent> {
    if (this.segmentOpen) throw new Error('a segment is already streaming for this turn')
    this.segmentOpen = true
    this.clearIdle()
    let sawCall = false
    try {
      while (true) {
        const event = this.queue.shift()
        if (event) {
          if (event.type === 'tool-call') sawCall = true
          if (event.type === 'finish') yield* this.unreported()
          yield event
          if (event.type === 'finish') {
            this.end()
            return
          }
          continue
        }
        const pausing = sawCall && this.pending.size > 0
        const waitFor = pausing ? PAUSE_DEBOUNCE_MS : this.cls === 'debate' ? DEBATE_IDLE_MS : null
        const timedOut = await new Promise<boolean>((resolve) => {
          const timer = waitFor === null ? null : setTimeout(() => resolve(true), waitFor)
          this.wake = () => {
            if (timer) clearTimeout(timer)
            resolve(false)
          }
        })
        this.wake = null
        if (timedOut && this.queue.length === 0 && !pausing) {
          this.cancel()
          yield* this.unreported()
          yield { type: 'finish', outcome: { kind: 'failed', message: 'No event from the debate model for 10 minutes.' } }
          return
        }
        if (timedOut && this.queue.length === 0 && this.pending.size > 0) {
          yield* this.unreported()
          yield { type: 'paused', turnId: this.id }
          this.armIdle()
          return
        }
      }
    }
    finally {
      this.segmentOpen = false
    }
  }

  private *unreported(): Generator<Usage> {
    const usage = this.takeUsage()
    if (usage) yield usage
  }

  cancel() {
    if (this.done) return
    this.abort.abort()
    for (const p of this.pending.values()) p.resolve({ output: 'Stopped.', isError: true })
    this.pending.clear()
    this.end()
  }

  private end() {
    if (this.done) return
    this.done = true
    this.clearIdle()
    if (!this.abort.signal.aborted) this.abort.abort()
    this.onEnd(this)
  }

  private armIdle() {
    this.clearIdle()
    this.idleTimer = setTimeout(() => this.cancel(), IDLE_TTL_MS)
  }

  private clearIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }
}

export class TurnRegistry {
  private turns = new Map<string, Turn>()
  private debateRunning = 0
  private debateWaiters: Array<() => void> = []

  constructor(private maxDebate: number) {}

  /** Debate turns wait for one of `maxDebate` slots; chat and small turns never wait. */
  async create(req: TurnRequest, cls: TurnClass, signal: AbortSignal): Promise<Turn | null> {
    if (cls === 'debate') {
      while (this.debateRunning >= this.maxDebate) {
        if (signal.aborted) return null
        const freed = await new Promise<boolean>((resolve) => {
          const wake = () => {
            signal.removeEventListener('abort', leave)
            resolve(true)
          }
          const leave = () => {
            this.debateWaiters.splice(this.debateWaiters.indexOf(wake), 1)
            resolve(false)
          }
          this.debateWaiters.push(wake)
          signal.addEventListener('abort', leave, { once: true })
        })
        if (!freed) return null
        if (signal.aborted) {
          // Hand the freed slot on rather than losing it.
          this.debateWaiters.shift()?.()
          return null
        }
      }
      if (signal.aborted) return null
      this.debateRunning++
    }
    const turn = new Turn(req, cls, (t) => {
      this.turns.delete(t.id)
      if (t.cls === 'debate') {
        this.debateRunning--
        this.debateWaiters.shift()?.()
      }
    })
    this.turns.set(turn.id, turn)
    return turn
  }

  get(id: string): Turn | undefined {
    return this.turns.get(id)
  }

  cancelAll() {
    for (const t of this.turns.values()) t.cancel()
  }
}
