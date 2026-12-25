import { APICallError, RetryError } from 'ai'
import { AgentUnavailableError } from '../../llm/runner-client'
import { DATA_ONLY_GAP } from './present'

/** Why no model wrote the brief, in words for the owner. Anything not recognised stays general: its message is for the log. */
export function whyNoAnalysis(thrown: unknown, timezone: string): string {
  const err = RetryError.isInstance(thrown) ? thrown.lastError : thrown
  if (err instanceof AgentUnavailableError) {
    if (err.reason === 'signed-out' || err.reason === 'budget') return `${err.message} Nothing was analysed.`
    if (err.reason === 'unreachable') return 'The agent runner could not be reached, so nothing was analysed.'
    const engine = err.message.match(/^(Claude Code|Codex)\b/)?.[0] ?? 'The analysis engine'
    const retry = err.message.match(/\btry again (?:at|in) [\w:, ]{1,40}/i)?.[0].trim()
    const until = err.resetsAt ? ` until ${localTime(err.resetsAt, timezone)}` : retry ? ` (${retry})` : ''
    return `${engine} reached its plan limit${until}, so nothing was analysed.`
  }
  if (APICallError.isInstance(err)) {
    if (err.statusCode === 401 || err.statusCode === 403) return 'The model provider refused its key, so nothing was analysed. Check it under Settings → models.'
    if (err.statusCode === 402 || err.statusCode === 429) return 'The model provider is out of credit or over its limit, so nothing was analysed.'
  }
  return DATA_ONLY_GAP
}

function localTime(iso: string, timeZone: string): string {
  const at = new Date(iso)
  const day = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'long' }).format(at)
  const time = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' }).format(at)
  return `${day}, ${time}`
}
