import { defineEventHandler } from 'h3'
import { deleteAgent } from '../../../../lib/agents'
import { agentIdParam } from '../_id'

export default defineEventHandler(async (event) => {
  await deleteAgent(agentIdParam(event))
  return { ok: true }
})
