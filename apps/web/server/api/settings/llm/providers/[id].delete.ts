import { createError, defineEventHandler } from 'h3'
import { deleteProvider } from '../../../../lib/llm-providers'
import { providerIdParam } from '../_params'

export default defineEventHandler(async (event) => {
  const outcome = await deleteProvider(await providerIdParam(event))
  if (outcome === 'not-found') throw createError({ statusCode: 404, statusMessage: 'Provider not found' })
  if (outcome === 'in-use') {
    throw createError({ statusCode: 409, statusMessage: 'An agent uses this provider. Point the agent at another provider first.' })
  }
  return { ok: true }
})
