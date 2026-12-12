import { createError, defineEventHandler, getRouterParam } from 'h3'
import { runnerCall } from '../../_proxy'

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id') ?? ''
  if (!/^[\w-]{1,100}$/.test(id)) throw createError({ statusCode: 404, statusMessage: 'No such sign-in' })
  return runnerCall<{ state: 'pending' | 'done' | 'failed' | 'unknown' }>(`/engines/codex/login/${encodeURIComponent(id)}`)
})
