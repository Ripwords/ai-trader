import { homedir } from 'node:os'
import { join } from 'node:path'

export function runnerHome(): string {
  return process.env.RUNNER_HOME || join(homedir(), '.ai-trader-runner')
}

const PASS_THROUGH = [
  'PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'TZ',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
]

/**
 * The environment an engine process gets: an allowlist, never the runner's
 * own. API keys in particular must not reach Claude Code, which prefers
 * ANTHROPIC_API_KEY over the plan login and would silently bill it.
 */
export function engineEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of PASS_THROUGH) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  return env
}
