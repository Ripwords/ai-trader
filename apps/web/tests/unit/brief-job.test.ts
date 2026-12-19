import { beforeEach, describe, expect, it, vi } from 'vitest'
import { JOBS, JOB_META, jobAssignmentsSchema, type Agent, type JobAssignments } from '../../types/agent-config'

const CHAT = '11111111-1111-4111-8111-111111111111'
const SMALL = '22222222-2222-4222-8222-222222222222'
const BRIEF = '33333333-3333-4333-8333-333333333333'
const BACKUP = '44444444-4444-4444-8444-444444444444'

const saved = vi.hoisted(() => ({ value: null as unknown, agents: {} as Record<string, unknown> }))
const runnerSettings = vi.hoisted(() => [] as Array<Record<string, unknown>>)

vi.mock('../../db/client', () => ({
  getDb: () => ({ select: () => ({ from: () => ({ where: () => ({ limit: async () => saved.value === null ? [] : [{ value: saved.value }] }) }) }) }),
}))
vi.mock('../../server/lib/agents', async (original) => {
  const real = await original<typeof import('../../server/lib/agents')>()
  return { ...real, getAgent: async (id: string) => saved.agents[id] ?? null }
})
vi.mock('../../server/llm/runner-model', () => ({
  RunnerLanguageModel: class {
    constructor(settings: Record<string, unknown>) { runnerSettings.push(settings) }
    release = async () => {}
  },
}))

const { getJobAssignments } = await import('../../server/lib/agents')
const { resolveAgent } = await import('../../server/llm/model')

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id, name: id.slice(0, 4), engine: 'claude-code', providerId: null, modelId: 'm', effort: null,
  instructions: '', toolAccess: 'read', webSearch: true, backupAgentId: null, ...over,
})

const BEFORE_BRIEFS = { chat: CHAT, strategy: CHAT, risk: CHAT, debate_deep: CHAT, debate_fast: SMALL, small: SMALL }

beforeEach(() => {
  runnerSettings.length = 0
  saved.agents = { [CHAT]: agent(CHAT), [SMALL]: agent(SMALL), [BRIEF]: agent(BRIEF, { backupAgentId: BACKUP }), [BACKUP]: agent(BACKUP, { engine: 'codex' }) }
})

describe('the brief job', () => {
  it('is a job the owner can assign', () => {
    expect(JOBS).toContain('brief')
    expect(JOB_META.brief.label).toBeTruthy()
  })

  it('follows the chat agent on an install whose assignments were saved before it existed', async () => {
    saved.value = BEFORE_BRIEFS
    expect(await getJobAssignments()).toEqual({ ...BEFORE_BRIEFS, brief: CHAT })
    expect((await resolveAgent('brief')).agent.id).toBe(CHAT)
  })

  it('keeps an explicit assignment', async () => {
    saved.value = { ...BEFORE_BRIEFS, brief: BRIEF }
    expect((await resolveAgent('brief')).agent.id).toBe(BRIEF)
  })

  it('still refuses assignments missing any other job', () => {
    const { small: _small, ...rest } = BEFORE_BRIEFS
    expect(jobAssignmentsSchema.safeParse(rest).success).toBe(false)
    expect(jobAssignmentsSchema.safeParse({ ...BEFORE_BRIEFS, brief: 'nope' }).success).toBe(false)
    expect(jobAssignmentsSchema.safeParse(null).success).toBe(false)
    const parsed: JobAssignments = jobAssignmentsSchema.parse(BEFORE_BRIEFS)
    expect(parsed.brief).toBe(CHAT)
  })

  it('runs in the runner\'s background slots with engine web search off, backup included', async () => {
    saved.value = { ...BEFORE_BRIEFS, brief: BRIEF }
    await resolveAgent('brief')
    expect(runnerSettings).toHaveLength(2)
    for (const s of runnerSettings) expect(s).toMatchObject({ webSearch: false, turnClass: 'debate' })
  })

  it('leaves web search alone for the other jobs', async () => {
    saved.value = BEFORE_BRIEFS
    await resolveAgent('chat')
    expect(runnerSettings[0]).toMatchObject({ webSearch: true, turnClass: 'chat' })
  })
})
