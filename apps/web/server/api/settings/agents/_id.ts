import { createError, getRouterParam, type H3Event } from 'h3'

export function agentIdParam(event: H3Event): string {
  const id = getRouterParam(event, 'id') ?? ''
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw createError({ statusCode: 404, statusMessage: 'Agent not found' })
  return id
}
