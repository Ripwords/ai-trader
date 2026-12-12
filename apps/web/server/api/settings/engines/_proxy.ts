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
