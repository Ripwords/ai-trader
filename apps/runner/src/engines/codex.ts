import type { EngineContext, Outcome, TurnRequest } from '../protocol.js'
import { CodexRpc } from './codex-rpc.js'

/** Longer than the slowest tool (a debate run), in seconds. */
const TOOL_TIMEOUT_SEC = 65 * 60

/** Everything except our MCP tools, off. `apply_patch` has no switch; the read-only sandbox and an empty environment block it. */
const FEATURES_OFF = [
  'shell_tool', 'unified_exec', 'view_image', 'image_generation', 'multi_agent', 'goals', 'apps',
  'plugins', 'tool_suggest', 'browser_use', 'computer_use', 'sleep_tool', 'memories',
  'remote_plugin', 'daemon_auto_start',
]

export function codexConfig(req: Pick<TurnRequest, 'webSearch'>, mcpUrl: string | null): Record<string, unknown> {
  return {
    web_search: req.webSearch ? 'live' : 'disabled',
    // Local only: nothing is kept or synced beyond the model call itself.
    'analytics.enabled': false,
    'feedback.enabled': false,
    'history.persistence': 'none',
    'otel.exporter': 'none',
    'check_for_update_on_startup': false,
    ...Object.fromEntries(FEATURES_OFF.map(f => [`features.${f}`, false])),
    ...(mcpUrl
      ? { 'mcp_servers.app.url': mcpUrl, 'mcp_servers.app.tool_timeout_sec': TOOL_TIMEOUT_SEC, 'mcp_servers.app.startup_timeout_sec': 20, 'mcp_servers.app.default_tools_approval_mode': 'approve' }
      : {}),
  }
}

interface TurnCompleted {
  turn: { id: string; status: string; error: { message: string; codexErrorInfo: unknown } | null }
}

export async function runCodex(req: TurnRequest, ctx: EngineContext): Promise<void> {
  const rpc = new CodexRpc(codexConfig(req, ctx.mcpUrl), ctx.workDir)
  const stop = () => rpc.kill()
  let threadId: string | null = null
  let turnId: string | null = null
  const interrupt = () => {
    if (!threadId || !turnId) return stop()
    const timer = setTimeout(stop, 2_000)
    void rpc.call('turn/interrupt', { threadId, turnId }).catch(() => {}).finally(() => {
      clearTimeout(timer)
      stop()
    })
  }
  ctx.signal.addEventListener('abort', interrupt, { once: true })
  if (ctx.signal.aborted) stop()

  let usage = { inputTokens: 0, outputTokens: 0 }
  let lastError: { message: string; codexErrorInfo: unknown } | null = null
  const done = new Promise<TurnCompleted['turn']>((resolve) => {
    rpc.on('turn/completed', (p) => {
      ctx.signal.removeEventListener('abort', interrupt)
      resolve(p.turn as TurnCompleted['turn'])
    })
    void rpc.exited.then(() => resolve({ id: '', status: 'failed', error: lastError ?? { message: rpc.error?.message ?? 'Codex exited unexpectedly.', codexErrorInfo: null } }))
  })
  rpc.on('item/agentMessage/delta', p => ctx.emit({ type: 'text-delta', delta: String(p.delta ?? '') }))
  rpc.on('item/reasoning/summaryTextDelta', p => ctx.emit({ type: 'reasoning-delta', delta: String(p.delta ?? '') }))
  rpc.on('item/started', (p) => {
    const item = p.item as { type?: string; query?: unknown } | undefined
    if (item?.type === 'webSearch') ctx.emit({ type: 'web-search', query: typeof item.query === 'string' ? item.query : '' })
  })
  rpc.on('thread/tokenUsage/updated', (p) => {
    const total = (p.tokenUsage as { total?: { inputTokens?: number; outputTokens?: number } } | undefined)?.total
    if (total) usage = { inputTokens: total.inputTokens ?? 0, outputTokens: total.outputTokens ?? 0 }
  })
  rpc.on('error', (p) => {
    if (!p.willRetry) lastError = p.error as typeof lastError
  })

  try {
    await rpc.initialize()
    const thread = await rpc.call<{ thread: { id: string } }>('thread/start', {
      model: req.model,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      environments: [],
      cwd: ctx.workDir,
      baseInstructions: req.system,
      ephemeral: true,
    })
    threadId = thread.thread.id
    const started = await rpc.call<{ turn: { id: string } }>('turn/start', {
      threadId,
      input: [{ type: 'text', text: req.transcript, text_elements: [] }],
      ...(req.effort ? { effort: req.effort } : {}),
      ...(req.outputSchema ? { outputSchema: req.outputSchema } : {}),
    })
    turnId = started.turn.id
    const turn = await done
    if (usage.inputTokens || usage.outputTokens) ctx.emit({ type: 'usage', ...usage })
    if (ctx.signal.aborted || turn.status === 'interrupted') {
      ctx.emit({ type: 'finish', outcome: { kind: 'stopped' } })
      return
    }
    if (turn.status === 'completed') {
      ctx.emit({ type: 'finish', outcome: { kind: 'finished' } })
      return
    }
    ctx.emit({ type: 'finish', outcome: classify(turn.error ?? lastError) })
  }
  catch (err) {
    if (ctx.signal.aborted) {
      ctx.emit({ type: 'finish', outcome: { kind: 'stopped' } })
      return
    }
    ctx.emit({ type: 'finish', outcome: classify({ message: err instanceof Error ? err.message : String(err), codexErrorInfo: null }) })
  }
  finally {
    ctx.signal.removeEventListener('abort', interrupt)
    stop()
  }
}

function classify(error: { message: string; codexErrorInfo: unknown } | null): Outcome {
  const info = error?.codexErrorInfo
  const message = error?.message || 'Codex failed.'
  if (info === 'unauthorized' || /not logged in|login|unauthorized|401/i.test(message)) {
    return { kind: 'signed-out', message: 'Codex is signed out. Sign in again under Settings → models.' }
  }
  if (info === 'usageLimitExceeded' || info === 'rateLimitExceeded' || /usage limit|rate limit/i.test(message)) {
    return { kind: 'limit', message: `Codex reached its plan limit. ${message}` }
  }
  return { kind: 'failed', message }
}
