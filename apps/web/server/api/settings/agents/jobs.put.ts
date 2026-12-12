import { createError, defineEventHandler, readBody } from 'h3'
import { jobAssignmentsSchema } from '../../../../types/agent-config'
import { saveJobAssignments } from '../../../lib/agents'

export default defineEventHandler(async (event) => {
  const parsed = jobAssignmentsSchema.safeParse(await readBody(event))
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'Pick an agent for every job.' })
  await saveJobAssignments(parsed.data)
  return { jobs: parsed.data }
})
