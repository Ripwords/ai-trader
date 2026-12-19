import { z } from 'zod'

export const ENGINE_KINDS = ['api', 'claude-code', 'codex'] as const
export type EngineKind = typeof ENGINE_KINDS[number]
/** Engines that run on the owner's plan through the runner. */
export type PlanEngine = Exclude<EngineKind, 'api'>
export const PLAN_ENGINES: readonly PlanEngine[] = ['claude-code', 'codex']

export const ENGINE_META: Record<PlanEngine, { label: string; plan: string }> = {
  'claude-code': { label: 'Claude Code', plan: 'Claude plan' },
  'codex': { label: 'Codex', plan: 'ChatGPT plan' },
}

export const TOOL_ACCESS = ['none', 'read', 'full'] as const
export type ToolAccess = typeof TOOL_ACCESS[number]
export const TOOL_ACCESS_META: Record<ToolAccess, { label: string; description: string }> = {
  none: { label: 'No tools', description: 'Answers from the conversation only.' },
  read: { label: 'Everything except trading', description: 'All tools except placing, changing or cancelling orders and the algo kill switch.' },
  full: { label: 'Full', description: 'Every tool. Real-money orders still need your typed confirmation.' },
}

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export interface Agent {
  id: string
  name: string
  engine: EngineKind
  /** Set when engine is 'api'. */
  providerId: string | null
  modelId: string
  effort: string | null
  instructions: string
  toolAccess: ToolAccess
  webSearch: boolean
  backupAgentId: string | null
}

export const JOBS = ['chat', 'strategy', 'risk', 'debate_deep', 'debate_fast', 'brief', 'small'] as const
export type Job = typeof JOBS[number]
export const JOB_META: Record<Job, { label: string; description: string }> = {
  chat: { label: 'Chat', description: 'The chat page. You can switch agents per chat.' },
  strategy: { label: 'Strategy writing', description: 'The assistant in the algo strategy editor.' },
  risk: { label: 'Risk report', description: 'The deep risk-score report.' },
  debate_deep: { label: 'Debate: deciding roles', description: 'Research manager, risk judge and the confidence judge.' },
  debate_fast: { label: 'Debate: analysts and debaters', description: 'The four analysts, bull and bear, trader and risk debaters. Needs tools.' },
  brief: { label: 'Briefs', description: 'The analyst behind the morning and market briefs. Reads with tools, never trades, and does not use the engine\'s own web search.' },
  small: { label: 'Small tasks', description: 'Chat titles, memory from chat, news search angles. A fast, cheap agent works well.' },
}
export type JobAssignments = Record<Job, string>

const nameSchema = z.string().trim().min(1).max(64)

export const agentInputSchema = z.object({
  name: nameSchema,
  engine: z.enum(ENGINE_KINDS),
  providerId: z.string().uuid().nullable().default(null),
  modelId: z.string().trim().min(1).max(200),
  effort: z.enum(EFFORTS).nullable().default(null),
  instructions: z.string().max(4000).default(''),
  toolAccess: z.enum(TOOL_ACCESS),
  webSearch: z.boolean().default(false),
  backupAgentId: z.string().uuid().nullable().default(null),
}).superRefine((a, ctx) => {
  if (a.engine === 'api' && !a.providerId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['providerId'], message: 'Pick a provider.' })
  if (a.engine !== 'api' && a.providerId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['providerId'], message: 'Only API agents use a provider.' })
  if (a.engine === 'api' && a.webSearch) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['webSearch'], message: 'Web search is only available on Claude Code and Codex.' })
})
export type AgentInput = z.infer<typeof agentInputSchema>

/** Assignments saved before the brief job existed have no entry for it: it then follows the chat agent. */
export const jobAssignmentsSchema = z.preprocess(
  v => typeof v === 'object' && v !== null && 'chat' in v && !('brief' in v) ? { ...v, brief: v.chat } : v,
  z.object(Object.fromEntries(JOBS.map(j => [j, z.string().uuid()])) as Record<Job, z.ZodString>),
)

/** `<engine or provider kind>/<model>`: the key for pricing and usage rows. */
export type Billing = 'api' | 'plan'

export const engineStatusSchema = z.object({
  state: z.enum(['signed-in', 'signed-out', 'error', 'unreachable']),
  detail: z.string().optional(),
})
export type EngineStatus = z.infer<typeof engineStatusSchema>
