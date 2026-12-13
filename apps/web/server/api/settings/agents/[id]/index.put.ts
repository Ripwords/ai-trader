import { createError, defineEventHandler, readBody } from 'h3'
import { agentInputSchema } from '../../../../../types/agent-config'
import { updateAgent } from '../../../../lib/agents'
import { agentIdParam } from '../_id'

export default defineEventHandler(async (event) => {
  const id = agentIdParam(event)
  const parsed = agentInputSchema.safeParse(await readBody(event))
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: parsed.error.issues[0]?.message ?? 'Invalid agent' })
  return { agent: await updateAgent(id, parsed.data) }
})
