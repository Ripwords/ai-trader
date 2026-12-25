import type { EngineStatus, PlanEngine } from '../../types/agent-config'

/** Mirrors apps/runner/src/protocol.ts. */
export interface RunnerTool { name: string; description: string; inputSchema: Record<string, unknown> }
export interface RunnerTurnRequest {
  engine: PlanEngine
  model: string
  effort?: string | null
  system: string
  transcript: string
  tools: RunnerTool[]
  webSearch: boolean
  outputSchema?: Record<string, unknown> | null
}
export type RunnerOutcome =
  | { kind: 'finished' } | { kind: 'stopped' }
  | { kind: 'limit'; resetsAt?: string; message: string }
  | { kind: 'signed-out'; message: string }
  | { kind: 'failed'; message: string }
export type RunnerEvent =
  | { type: 'text-delta'; delta: string }
  | { type: 'reasoning-delta'; delta: string }
  | { type: 'tool-call'; callId: string; name: string; input: unknown }
  | { type: 'web-search'; query: string }
  | { type: 'paused'; turnId: string }
  /** What this segment used. The segments of a turn add up to its total. */
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'finish'; outcome: RunnerOutcome; output?: unknown }
export type TurnClass = 'chat' | 'small' | 'debate'

/** 'limit' is a plan's own limit; 'budget' is the owner's daily spending limit on API calls. */
export type UnavailableReason = 'limit' | 'signed-out' | 'unreachable' | 'budget'

/** The agent could not take the turn at all. A backup agent may answer instead. */
export class AgentUnavailableError extends Error {
  constructor(readonly reason: UnavailableReason, message: string, readonly resetsAt?: string) {
    super(message)
    this.name = 'AgentUnavailableError'
  }
}

function config() {
  const url = process.env.RUNNER_URL
  const secret = process.env.RUNNER_SECRET
  if (!url || !secret) {
    throw new AgentUnavailableError('unreachable', 'The agent runner is not configured. Set RUNNER_SECRET in .env and start the runner service.')
  }
  return { url: url.replace(/\/$/, ''), secret }
}

async function call(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const { url, secret } = config()
  const signal = init.signal ?? AbortSignal.timeout(init.timeoutMs ?? 30_000)
  try {
    return await fetch(`${url}${path}`, {
      ...init,
      signal,
      headers: { 'authorization': `Bearer ${secret}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
    })
  }
  catch (err) {
    if (signal.aborted && init.signal) throw err
    throw new AgentUnavailableError('unreachable', `The agent runner is unreachable: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function failure(res: Response): Promise<Error> {
  const body = await res.json().catch(() => ({})) as { error?: string }
  return new Error(`Agent runner ${res.status}: ${body.error ?? res.statusText}`)
}

async function* ndjson(res: Response): AsyncGenerator<RunnerEvent> {
  if (!res.body) return
  const decoder = new TextDecoder()
  let buf = ''
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true })
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (line) yield JSON.parse(line) as RunnerEvent
    }
  }
  if (buf.trim()) yield JSON.parse(buf) as RunnerEvent
}

/** Starts a turn; yields its first segment. */
export async function startTurn(req: RunnerTurnRequest, cls: TurnClass, signal?: AbortSignal): Promise<AsyncGenerator<RunnerEvent>> {
  const res = await call('/turns', { method: 'POST', body: JSON.stringify(req), headers: { 'x-turn-class': cls }, signal: signal ?? new AbortController().signal })
  if (!res.ok) throw await failure(res)
  return ndjson(res)
}

/** Hands tool results to a paused turn; yields its next segment. */
export async function resumeTurn(turnId: string, results: Array<{ callId: string; output: string; isError?: boolean }>, signal?: AbortSignal): Promise<AsyncGenerator<RunnerEvent>> {
  const res = await call(`/turns/${turnId}/results`, { method: 'POST', body: JSON.stringify({ results }), signal: signal ?? new AbortController().signal })
  if (res.status === 404) throw new Error('The agent runner lost this reply: it restarted, or the reply waited too long on a tool. Send the message again.')
  if (!res.ok) throw await failure(res)
  return ndjson(res)
}

/** Ends a turn. Returns the usage no segment has reported, or null. Never throws. */
export async function cancelTurn(turnId: string): Promise<{ inputTokens: number; outputTokens: number } | null> {
  try {
    const res = await call(`/turns/${turnId}`, { method: 'DELETE', timeoutMs: 5_000 })
    const { usage } = await res.json() as { usage?: { inputTokens: number; outputTokens: number } | null }
    return usage ?? null
  }
  catch {
    return null
  }
}

export async function engineStatuses(): Promise<Record<PlanEngine, EngineStatus>> {
  try {
    const res = await call('/engines', { timeoutMs: 45_000 })
    if (!res.ok) throw await failure(res)
    return await res.json() as Record<PlanEngine, EngineStatus>
  }
  catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { 'claude-code': { state: 'unreachable', detail }, 'codex': { state: 'unreachable', detail } }
  }
}

export async function runnerJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await call(path, { ...init, timeoutMs: 45_000 })
  if (!res.ok) throw await failure(res)
  return await res.json() as T
}
