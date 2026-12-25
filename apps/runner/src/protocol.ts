export type Engine = 'claude-code' | 'codex'
export const ENGINES: readonly Engine[] = ['claude-code', 'codex']

export type TurnClass = 'chat' | 'small' | 'debate'

export interface ToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface TurnRequest {
  engine: Engine
  model: string
  effort?: string | null
  /** Replaces the engine's own instructions. */
  system: string
  /** Rendered history plus the current message. */
  transcript: string
  tools: ToolSpec[]
  webSearch: boolean
  /** JSON Schema (draft-07) the final answer must match. */
  outputSchema?: Record<string, unknown> | null
}

export type Outcome =
  | { kind: 'finished' }
  | { kind: 'stopped' }
  | { kind: 'limit'; resetsAt?: string; message: string }
  | { kind: 'signed-out'; message: string }
  | { kind: 'failed'; message: string }

export type TurnEvent =
  | { type: 'text-delta'; delta: string }
  | { type: 'reasoning-delta'; delta: string }
  | { type: 'tool-call'; callId: string; name: string; input: unknown }
  | { type: 'web-search'; query: string }
  | { type: 'paused'; turnId: string }
  /** An engine emits its running total for the turn. A segment carries only what is new, right before it ends. */
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'finish'; outcome: Outcome; output?: unknown }

export interface ToolResult {
  callId: string
  output: string
  isError?: boolean
}

export type EngineState = 'signed-in' | 'signed-out' | 'error'
export interface EngineStatus {
  state: EngineState
  detail?: string
}

/** What an engine gets from the turn it runs. */
export interface EngineContext {
  emit(event: Exclude<TurnEvent, { type: 'paused' } | { type: 'tool-call' }>): void
  /** The relay URL serving this turn's tools, or null when the turn has none. */
  mcpUrl: string | null
  signal: AbortSignal
  workDir: string
}

export type RunEngine = (req: TurnRequest, ctx: EngineContext) => Promise<void>
