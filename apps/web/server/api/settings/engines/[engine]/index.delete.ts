import { createError, defineEventHandler, getRouterParam } from 'h3'
import { runnerCall } from '../_proxy'

/** Signs the engine out on the runner: removes the Claude token or the Codex login. */
export default defineEventHandler(async (event) => {
  const engine = getRouterParam(event, 'engine')
  if (engine !== 'claude-code' && engine !== 'codex') throw createError({ statusCode: 404, statusMessage: 'No such engine' })
  return runnerCall(`/engines/${engine}`, { method: 'DELETE' })
})
