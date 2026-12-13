import { execFile } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { EngineStatus } from './protocol.js'
import { claudeEnv, claudeTokenPath, readClaudeToken } from './engines/claude.js'
import { CodexRpc } from './engines/codex-rpc.js'
import { runnerHome } from './env.js'

const execFileP = promisify(execFile)
const require = createRequire(import.meta.url)

/** The Claude Code binary the Agent SDK ships for this platform. */
function claudeBin(): string {
  const sdk = createRequire(require.resolve('@anthropic-ai/claude-agent-sdk'))
  const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`
  return join(dirname(sdk.resolve(`${pkg}/package.json`)), 'claude')
}

export async function claudeStatus(): Promise<EngineStatus> {
  try {
    // Exits non-zero when signed out, still printing the JSON.
    const stdout = await execFileP(claudeBin(), ['auth', 'status', '--json'], { env: await claudeEnv(), cwd: runnerHome(), timeout: 20_000 })
      .then(r => r.stdout, (err: { stdout?: string }) => {
        if (err.stdout?.trim().startsWith('{')) return err.stdout
        throw err
      })
    const status = JSON.parse(stdout) as { loggedIn?: boolean; authMethod?: string }
    if (!status.loggedIn) return { state: 'signed-out' }
    return { state: 'signed-in', detail: status.authMethod === 'oauth_token' ? 'Signed in with a setup token' : 'Signed in' }
  }
  catch (err) {
    return { state: 'error', detail: err instanceof Error ? err.message.slice(0, 300) : String(err) }
  }
}

export async function saveClaudeToken(token: string): Promise<void> {
  const clean = token.trim()
  if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(clean)) throw new Error('That does not look like a token from `claude setup-token`.')
  await mkdir(runnerHome(), { recursive: true })
  await writeFile(claudeTokenPath(), clean, { mode: 0o600 })
}

export async function clearClaudeToken(): Promise<void> {
  await rm(claudeTokenPath(), { force: true })
}

export async function hasClaudeToken(): Promise<boolean> {
  return (await readClaudeToken()) !== null
}

/** One long-lived app-server for account work; turns use their own. */
let accountRpc: CodexRpc | null = null
async function codexAccount(): Promise<CodexRpc> {
  if (accountRpc) return accountRpc
  await mkdir(runnerHome(), { recursive: true })
  const rpc = new CodexRpc({ 'analytics.enabled': false, 'feedback.enabled': false, 'otel.exporter': 'none', 'check_for_update_on_startup': false }, runnerHome())
  void rpc.exited.then(() => { if (accountRpc === rpc) accountRpc = null })
  await rpc.initialize()
  accountRpc = rpc
  rpc.on('account/login/completed', (p) => {
    const id = typeof p.loginId === 'string' ? p.loginId : null
    if (id) logins.set(id, p.success ? 'done' : 'failed')
  })
  return rpc
}

const logins = new Map<string, 'pending' | 'done' | 'failed'>()

export async function codexStatus(): Promise<EngineStatus> {
  try {
    const rpc = await codexAccount()
    const res = await rpc.call<{ account: { type: string; email?: string | null; planType?: string } | null }>('account/read', { refreshToken: false })
    if (!res.account) return { state: 'signed-out' }
    if (res.account.type !== 'chatgpt') return { state: 'error', detail: 'Codex is signed in with an API key. Sign in with ChatGPT instead.' }
    return { state: 'signed-in', detail: res.account.planType ? `ChatGPT ${res.account.planType} plan` : 'Signed in with ChatGPT' }
  }
  catch (err) {
    return { state: 'error', detail: err instanceof Error ? err.message.slice(0, 300) : String(err) }
  }
}

export async function startCodexLogin(): Promise<{ loginId: string; verificationUrl: string; userCode: string }> {
  const rpc = await codexAccount()
  const res = await rpc.call<{ type: string; loginId: string; verificationUrl: string; userCode: string }>('account/login/start', { type: 'chatgptDeviceCode' })
  logins.set(res.loginId, 'pending')
  return { loginId: res.loginId, verificationUrl: res.verificationUrl, userCode: res.userCode }
}

export function codexLoginState(loginId: string): 'pending' | 'done' | 'failed' | 'unknown' {
  return logins.get(loginId) ?? 'unknown'
}

export async function codexLogout(): Promise<void> {
  const rpc = await codexAccount()
  await rpc.call('account/logout', undefined)
}

export async function codexModels(): Promise<string[]> {
  const rpc = await codexAccount()
  const res = await rpc.call<{ data: Array<{ id: string; isDefault?: boolean }> }>('model/list', {})
  // Codex's own default goes first, so the agent form can preselect it.
  return [...res.data].sort((x, y) => Number(!!y.isDefault) - Number(!!x.isDefault)).map(m => m.id)
}

/** Claude Code takes these ids and the short aliases. */
export const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']

export function shutdownAuth() {
  accountRpc?.kill()
}
