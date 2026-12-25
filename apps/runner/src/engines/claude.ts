import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { query, type EffortLevel, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { EngineContext, Outcome, TurnRequest } from '../protocol.js'
import { engineEnv, runnerHome } from '../env.js'

const EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']
/** Longer than the slowest tool (a debate run), in ms. */
const TOOL_TIMEOUT_MS = 65 * 60 * 1000

export const claudeTokenPath = () => join(runnerHome(), 'claude-token')

export async function readClaudeToken(): Promise<string | null> {
  const token = await readFile(claudeTokenPath(), 'utf8').catch(() => '')
  return token.trim() || null
}

export async function claudeEnv(): Promise<Record<string, string>> {
  const token = await readClaudeToken()
  return {
    ...engineEnv(),
    ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}),
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    MCP_TOOL_TIMEOUT: String(TOOL_TIMEOUT_MS),
    // Claude Code also aborts a tool call that is silent for 300 s, separately
    // from the timeout above. A debate tool is silent for minutes.
    CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: String(TOOL_TIMEOUT_MS),
  }
}

/** The locked-down options every Claude turn runs with. Exported for the lockdown test. */
export function claudeOptions(req: TurnRequest, ctx: Pick<EngineContext, 'mcpUrl' | 'workDir'>, env: Record<string, string>, abortController: AbortController): Options {
  const toolNames = req.tools.map(t => `mcp__app__${t.name}`)
  return {
    systemPrompt: req.system,
    model: req.model,
    ...(req.effort && (EFFORTS as readonly string[]).includes(req.effort) ? { effort: req.effort as EffortLevel } : {}),
    includePartialMessages: true,
    tools: req.webSearch ? ['WebSearch'] : [],
    allowedTools: [...toolNames, ...(req.webSearch ? ['WebSearch'] : [])],
    settingSources: [],
    strictMcpConfig: true,
    permissionMode: 'dontAsk',
    mcpServers: ctx.mcpUrl ? { app: { type: 'http', url: ctx.mcpUrl, alwaysLoad: true, timeout: TOOL_TIMEOUT_MS } } : {},
    ...(req.outputSchema ? { outputFormat: { type: 'json_schema', schema: req.outputSchema } } : {}),
    cwd: ctx.workDir,
    env,
    abortController,
    persistSession: false,
    spawnClaudeCodeProcess({ command, args, cwd, env, signal }) {
      const child = spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'ignore'] })
      // The SDK marks stdin unready on EPIPE but can still be waiting for output.
      const fail = (err: Error) => abortController.abort(err)
      child.on('error', fail)
      child.stdin.on('error', fail)
      child.stdout.on('error', fail)
      const closed = () => {
        if (child.exitCode === null && child.signalCode === null && !child.stdin.writableEnded) {
          fail(new Error('Claude Code closed its pipe.'))
        }
      }
      child.stdin.once('close', closed)
      child.stdout.once('end', closed)
      child.stdout.once('close', closed)
      return child
    },
  }
}

export async function runClaude(req: TurnRequest, ctx: EngineContext): Promise<void> {
  const abortController = new AbortController()
  const stop = () => abortController.abort()
  ctx.signal.addEventListener('abort', stop, { once: true })
  const options = claudeOptions(req, ctx, await claudeEnv(), abortController)

  let limitInfo: { resetsAt?: number } | null = null
  let assistantError: string | null = null
  let finished = false
  /** Model calls that ended, and the one still being written. */
  const ended = { input: 0, output: 0 }
  let current = { input: 0, output: 0 }
  const emitUsage = () => ctx.emit({ type: 'usage', inputTokens: ended.input + current.input, outputTokens: ended.output + current.output })
  try {
    if (ctx.signal.aborted) stop()
    for await (const msg of query({ prompt: req.transcript, options })) {
      if (abortController.signal.aborted) break
      handle(msg)
      if (finished) break
    }
  }
  catch (err) {
    if (finished) return
    if (ctx.signal.aborted) {
      ctx.emit({ type: 'finish', outcome: { kind: 'stopped' } })
      return
    }
    throw abortController.signal.reason ?? err
  }
  finally {
    ctx.signal.removeEventListener('abort', stop)
  }
  if (!finished && !ctx.signal.aborted) abortController.signal.throwIfAborted()
  if (!finished) ctx.emit({ type: 'finish', outcome: ctx.signal.aborted ? { kind: 'stopped' } : { kind: 'failed', message: 'Claude Code ended without a result.' } })

  function handle(msg: SDKMessage) {
    switch (msg.type) {
      case 'stream_event': {
        if (msg.parent_tool_use_id) return
        const ev = msg.event
        if (ev.type === 'message_start') {
          const u = ev.message.usage
          ended.input += current.input
          ended.output += current.output
          current = { input: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens }
          emitUsage()
          return
        }
        if (ev.type === 'message_delta') {
          current.output = ev.usage.output_tokens
          emitUsage()
          return
        }
        if (ev.type === 'content_block_delta') {
          if (ev.delta.type === 'text_delta') ctx.emit({ type: 'text-delta', delta: ev.delta.text })
          else if (ev.delta.type === 'thinking_delta') ctx.emit({ type: 'reasoning-delta', delta: ev.delta.thinking })
        }
        else if (ev.type === 'content_block_start' && ev.content_block.type === 'server_tool_use' && ev.content_block.name === 'web_search') {
          const input = ev.content_block.input as { query?: unknown } | undefined
          ctx.emit({ type: 'web-search', query: typeof input?.query === 'string' ? input.query : '' })
        }
        return
      }
      case 'rate_limit_event':
        if (msg.rate_limit_info.status === 'rejected') limitInfo = { resetsAt: msg.rate_limit_info.resetsAt }
        return
      case 'assistant':
        if (msg.error) assistantError = msg.error
        return
      case 'result': {
        let input = 0
        let output = 0
        for (const u of Object.values(msg.modelUsage ?? {})) {
          input += (u.inputTokens ?? 0) + (u.cacheReadInputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0)
          output += u.outputTokens ?? 0
        }
        if (input || output) ctx.emit({ type: 'usage', inputTokens: input, outputTokens: output })
        finished = true
        if (msg.subtype === 'success' && !msg.is_error) {
          ctx.emit({ type: 'finish', outcome: { kind: 'finished' }, ...(msg.structured_output !== undefined ? { output: msg.structured_output } : {}) })
          return
        }
        const text = msg.subtype === 'success' ? msg.result : msg.errors.join('; ')
        ctx.emit({ type: 'finish', outcome: ctx.signal.aborted ? { kind: 'stopped' } : classify(text) })
        return
      }
      default:
        return
    }
  }

  function classify(text: string): Outcome {
    const message = text || assistantError || 'Claude Code failed.'
    if (assistantError === 'authentication_failed' || assistantError === 'oauth_org_not_allowed' || /not logged in|invalid api key|oauth token|authentication/i.test(message)) {
      return { kind: 'signed-out', message: 'Claude Code is signed out. Sign in again under Settings → models.' }
    }
    if (limitInfo || assistantError === 'rate_limit' || assistantError === 'billing_error' || /usage limit|rate limit|limit reached/i.test(message)) {
      const resetsAt = limitInfo?.resetsAt ? new Date(limitInfo.resetsAt * 1000).toISOString() : undefined
      return { kind: 'limit', message: `Claude Code reached its plan limit${resetsAt ? `; it resets at ${resetsAt}` : ''}.`, ...(resetsAt ? { resetsAt } : {}) }
    }
    return { kind: 'failed', message }
  }
}
