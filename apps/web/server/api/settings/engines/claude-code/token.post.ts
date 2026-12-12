import { createError, defineEventHandler, readBody } from 'h3'
import { runnerCall } from '../_proxy'

/** Stores a `claude setup-token` token on the runner. It never comes back out. */
export default defineEventHandler(async (event) => {
  const { token } = await readBody<{ token?: unknown }>(event)
  if (typeof token !== 'string' || !token.trim()) throw createError({ statusCode: 400, statusMessage: 'Paste the token that claude setup-token printed.' })
  return runnerCall('/engines/claude-code/token', { method: 'POST', body: JSON.stringify({ token: token.trim() }) })
})
