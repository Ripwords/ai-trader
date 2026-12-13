import { createError } from 'h3'
import { runnerJson } from '../../../llm/runner-client'

/** A runner call whose failure reaches Settings as a readable message. */
export async function runnerCall<T>(path: string, init: RequestInit = {}): Promise<T> {
  try {
    return await runnerJson<T>(path, init)
  }
  catch (err) {
    const message = err instanceof Error ? err.message.replace(/^Agent runner \d+: /, '') : String(err)
    throw createError({ statusCode: 502, statusMessage: message.slice(0, 300) })
  }
}

export type PlanEngine = 'claude-code' | 'codex'

/** The models the engine offers; its default comes first. */
export const engineModels = (engine: PlanEngine) => async () =>
  ({ models: await runnerCall<string[]>(`/engines/${engine}/models`) })

/** Signs the engine out on the runner: removes the Claude token or the Codex login. */
export const engineSignOut = (engine: PlanEngine) => () =>
  runnerCall(`/engines/${engine}`, { method: 'DELETE' })
