import { and, eq, ne, or } from 'drizzle-orm'
import { createError } from 'h3'
import { getDb } from '../../db/client'
import { agents, appSettings, llmProviders } from '../../db/schema'
import { JOBS, jobAssignmentsSchema, type Agent, type AgentInput, type Job, type JobAssignments, type ToolAccess } from '../../types/agent-config'
import { getOwnerId } from '../db/repo'
import { getLlmSettings } from './llm-settings'

export const AGENT_JOBS_KEY = 'agent_jobs'

type Row = typeof agents.$inferSelect

function toAgent(r: Row): Agent {
  return {
    id: r.id,
    name: r.name,
    engine: r.engine as Agent['engine'],
    providerId: r.providerId,
    modelId: r.modelId,
    effort: r.effort,
    instructions: r.instructions,
    toolAccess: r.toolAccess as ToolAccess,
    webSearch: r.webSearch,
    backupAgentId: r.backupAgentId,
  }
}

export async function listAgents(): Promise<Agent[]> {
  const rows = await getDb().select().from(agents).orderBy(agents.createdAt)
  return rows.map(toAgent)
}

export async function getAgent(id: string): Promise<Agent | null> {
  const [row] = await getDb().select().from(agents).where(eq(agents.id, id)).limit(1)
  return row ? toAgent(row) : null
}

export async function getJobAssignments(): Promise<JobAssignments | null> {
  const [row] = await getDb().select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, AGENT_JOBS_KEY)).limit(1)
  const parsed = jobAssignmentsSchema.safeParse(row?.value)
  return parsed.success ? parsed.data : null
}

async function assertBackupAllowed(id: string | null, input: AgentInput) {
  if (!input.backupAgentId) return
  if (input.backupAgentId === id) throw createError({ statusCode: 400, statusMessage: 'An agent cannot be its own backup.' })
  const backup = await getAgent(input.backupAgentId)
  if (!backup) throw createError({ statusCode: 400, statusMessage: 'The backup agent no longer exists.' })
  // One backup, not a chain: a backup that has its own backup would chain.
  if (backup.backupAgentId) throw createError({ statusCode: 400, statusMessage: `${backup.name} has a backup of its own. Pick an agent without one.` })
}

async function assertProvider(input: AgentInput) {
  if (input.engine !== 'api' || !input.providerId) return
  const [p] = await getDb().select({ id: llmProviders.id }).from(llmProviders).where(eq(llmProviders.id, input.providerId)).limit(1)
  if (!p) throw createError({ statusCode: 400, statusMessage: 'The selected provider no longer exists.' })
}

function nameTaken(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } }
  return e.code === '23505' || e.cause?.code === '23505'
}

export async function createAgent(input: AgentInput): Promise<Agent> {
  await assertProvider(input)
  await assertBackupAllowed(null, input)
  try {
    const [row] = await getDb().insert(agents).values({ ...input, ownerId: await getOwnerId() }).returning()
    const agent = toAgent(row!)
    // The first agent takes every job, so a new setup works with one step.
    if (!await getJobAssignments()) {
      const jobs = Object.fromEntries(JOBS.map(j => [j, agent.id])) as JobAssignments
      await getDb().insert(appSettings).values({ key: AGENT_JOBS_KEY, value: jobs }).onConflictDoNothing()
    }
    return agent
  }
  catch (err) {
    if (nameTaken(err)) throw createError({ statusCode: 409, statusMessage: `An agent named ${input.name} already exists.` })
    throw err
  }
}

export async function updateAgent(id: string, input: AgentInput): Promise<Agent> {
  await assertProvider(input)
  await assertBackupAllowed(id, input)
  // An agent that is someone's backup cannot gain a backup of its own.
  if (input.backupAgentId) {
    const [dependent] = await getDb().select({ name: agents.name }).from(agents).where(eq(agents.backupAgentId, id)).limit(1)
    if (dependent) throw createError({ statusCode: 400, statusMessage: `This agent is the backup for ${dependent.name}, so it cannot have a backup itself.` })
  }
  if (input.toolAccess === 'none') {
    const jobs = await getJobAssignments()
    if (jobs?.debate_fast === id) throw createError({ statusCode: 400, statusMessage: 'This agent runs the debate analysts, which need tools. Give it tool access, or assign another agent first.' })
  }
  try {
    const [row] = await getDb().update(agents).set({ ...input, updatedAt: new Date() }).where(eq(agents.id, id)).returning()
    if (!row) throw createError({ statusCode: 404, statusMessage: 'Agent not found' })
    return toAgent(row)
  }
  catch (err) {
    if (nameTaken(err)) throw createError({ statusCode: 409, statusMessage: `An agent named ${input.name} already exists.` })
    throw err
  }
}

/** Refused while a job or another agent's backup uses it. */
export async function deleteAgent(id: string): Promise<void> {
  const jobs = await getJobAssignments()
  const job = jobs ? JOBS.find(j => jobs[j] === id) : undefined
  if (job) throw createError({ statusCode: 409, statusMessage: 'A job uses this agent. Assign another agent to it first.' })
  const [dependent] = await getDb().select({ name: agents.name }).from(agents).where(and(eq(agents.backupAgentId, id), ne(agents.id, id))).limit(1)
  if (dependent) throw createError({ statusCode: 409, statusMessage: `This agent is the backup for ${dependent.name}. Remove it there first.` })
  const deleted = await getDb().delete(agents).where(eq(agents.id, id)).returning({ id: agents.id })
  if (deleted.length === 0) throw createError({ statusCode: 404, statusMessage: 'Agent not found' })
}

export async function saveJobAssignments(jobs: JobAssignments): Promise<void> {
  const ids = [...new Set(Object.values(jobs))]
  const rows = await getDb().select().from(agents).where(or(...ids.map(id => eq(agents.id, id))))
  if (rows.length !== ids.length) throw createError({ statusCode: 400, statusMessage: 'A selected agent no longer exists.' })
  const fast = rows.find(r => r.id === jobs.debate_fast)
  if (fast?.toolAccess === 'none') throw createError({ statusCode: 400, statusMessage: 'The debate analysts need tools. Pick an agent with tool access for "Debate: analysts and debaters".' })
  await getDb()
    .insert(appSettings)
    .values({ key: AGENT_JOBS_KEY, value: jobs })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: jobs, updatedAt: new Date() } })
}

/** Is any agent using this provider? Deleting it is refused while one is. */
export async function providerInUse(providerId: string): Promise<boolean> {
  const [row] = await getDb().select({ id: agents.id }).from(agents).where(eq(agents.providerId, providerId)).limit(1)
  return !!row
}

/**
 * The first start after the upgrade turns the chat and quick model selection
 * into two agents with full tool access, assigned so that nothing changes
 * until the owner switches something. Idempotent: does nothing once any agent
 * or job assignment exists.
 */
export async function ensureAgentsMigrated(): Promise<'migrated' | 'skipped'> {
  const db = getDb()
  return db.transaction(async (tx) => {
    const [existing] = await tx.select({ id: agents.id }).from(agents).limit(1)
    const [jobsRow] = await tx.select({ key: appSettings.key }).from(appSettings).where(eq(appSettings.key, AGENT_JOBS_KEY)).limit(1)
    if (existing || jobsRow) return 'skipped'
    const selection = await getLlmSettings()
    if (!selection) return 'skipped'
    const ownerId = await getOwnerId()
    const make = async (ref: { providerId: string; modelId: string }, name: string) => {
      const [row] = await tx.insert(agents).values({
        ownerId, name: name.slice(0, 64), engine: 'api', providerId: ref.providerId, modelId: ref.modelId,
        effort: null, instructions: '', toolAccess: 'full', webSearch: false, backupAgentId: null,
      }).returning({ id: agents.id })
      return row!.id
    }
    const chatId = await make(selection.chat, selection.chat.modelId)
    const sameModel = selection.quick.providerId === selection.chat.providerId && selection.quick.modelId === selection.chat.modelId
    const quickName = selection.quick.modelId === selection.chat.modelId ? `${selection.quick.modelId} (quick)` : selection.quick.modelId
    const quickId = sameModel ? chatId : await make(selection.quick, quickName)
    const jobs: JobAssignments = { chat: chatId, strategy: chatId, risk: chatId, debate_deep: chatId, debate_fast: quickId, brief: chatId, small: quickId }
    await tx.insert(appSettings).values({ key: AGENT_JOBS_KEY, value: jobs })
    return 'migrated'
  })
}

export type { Job }
