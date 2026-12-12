import { defineEventHandler } from 'h3'
import { ensureAgentsMigrated, getJobAssignments, listAgents } from '../../../lib/agents'

export default defineEventHandler(async () => {
  await ensureAgentsMigrated()
  const [agents, jobs] = await Promise.all([listAgents(), getJobAssignments()])
  return { agents, jobs }
})
