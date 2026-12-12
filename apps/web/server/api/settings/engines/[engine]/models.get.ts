import { createError, defineEventHandler, getRouterParam } from 'h3'
import { runnerCall } from '../_proxy'

export default defineEventHandler(async (event) => {
  const engine = getRouterParam(event, 'engine')
  if (engine !== 'claude-code' && engine !== 'codex') throw createError({ statusCode: 404, statusMessage: 'No such engine' })
  return { models: await runnerCall<string[]>(`/engines/${engine}/models`) }
})
