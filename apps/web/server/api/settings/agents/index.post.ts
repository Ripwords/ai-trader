import { createError, defineEventHandler, readBody } from 'h3'
import { agentInputSchema } from '../../../../types/agent-config'
import { createAgent } from '../../../lib/agents'

export default defineEventHandler(async (event) => {
  const parsed = agentInputSchema.safeParse(await readBody(event))
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: parsed.error.issues[0]?.message ?? 'Invalid agent' })
  return { agent: await createAgent(parsed.data) }
})
