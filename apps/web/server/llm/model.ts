import { createAnthropic } from '@ai-sdk/anthropic'
import { createDeepSeek } from '@ai-sdk/deepseek'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModelV2, LanguageModelV2CallOptions } from '@ai-sdk/provider'
import { createError } from 'h3'
import type { Agent, Billing, EngineKind, Job } from '../../types/agent-config'
import { PROVIDER_KIND_META, type ModelRole, type ProviderKind } from '../../types/llm'
import type { ModelConfig } from '../lib/llm-settings'
import { ensureAgentsMigrated, getAgent, getJobAssignments } from '../lib/agents'
import { getProviderConnection } from '../lib/llm-providers'
import { withBackup, type BackupState } from './backup-model'
import { RunnerLanguageModel } from './runner-model'
import { TRADING_TOOLS } from './tool-access'
import type { TurnClass } from './runner-client'

export interface ResolvedModel {
  model: LanguageModelV2
  /** `<engine or provider kind>/<model id>`: the key for pricing, context windows and usage rows. */
  spec: string
  /** The API provider kind, or the plan engine. */
  providerKind: ProviderKind | Exclude<EngineKind, 'api'>
  modelId: string
}

export interface ModelInfo {
  spec: string
  provider: string
  modelId: string
  contextWindow: number
  outputReserve: number
  contextWindowSource: 'env' | 'known' | 'fallback'
}

const FALLBACK_CONTEXT_WINDOW = 128_000
const DEFAULT_OUTPUT_RESERVE = 8_000

const KNOWN_CONTEXT_WINDOWS: Record<string, number> = {
  'anthropic/claude-sonnet-4-6': 200_000,
  'anthropic/claude-opus-4-7': 200_000,
  'openai/gpt-4o': 128_000,
  'openai/gpt-4o-mini': 128_000,
  'google/gemini-2.5-pro': 1_048_576,
  // Verified against the live API 2026-09-05 by sending oversized prompts:
  // v4-flash accepted a 400,084-token prompt outright. The previous 128_000
  // here was stale by more than 3x, so long chats were being trimmed to a
  // fraction of what the model can actually hold. 400_000 is the measured
  // floor, not an advertised ceiling — raise it if a larger prompt lands.
  'deepseek/deepseek-v4-pro': 400_000,
  'deepseek/deepseek-v4-flash': 400_000,
}

function parsePositiveInt(value: string | undefined): number | null {
  if (!value) return null
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

export function getModelInfo(model: Pick<ResolvedModel, 'spec' | 'providerKind' | 'modelId'>): ModelInfo {
  const envWindow = parsePositiveInt(process.env.LLM_CONTEXT_WINDOW)
  const knownWindow = KNOWN_CONTEXT_WINDOWS[model.spec]
  const outputReserve = parsePositiveInt(process.env.LLM_OUTPUT_RESERVE) ?? DEFAULT_OUTPUT_RESERVE

  return {
    spec: model.spec,
    provider: model.providerKind,
    modelId: model.modelId,
    contextWindow: envWindow ?? knownWindow ?? FALLBACK_CONTEXT_WINDOW,
    outputReserve,
    contextWindowSource: envWindow ? 'env' : knownWindow ? 'known' : 'fallback',
  }
}

export function modelSpec(kind: ProviderKind, modelId: string): string {
  return `${kind}/${modelId}`
}

export function buildLanguageModel(config: ModelConfig): LanguageModelV2 {
  const apiKey = config.apiKey
  const baseURL = config.baseUrl ?? undefined
  switch (config.kind) {
    case 'anthropic':
      return createAnthropic({ apiKey, baseURL })(config.modelId)
    case 'openai':
      return createOpenAI({ apiKey, baseURL })(config.modelId)
    case 'google':
      return createGoogleGenerativeAI({ apiKey, baseURL })(config.modelId)
    case 'deepseek':
      return createDeepSeek({ apiKey, baseURL })(config.modelId)
    // OpenRouter speaks chat completions, not OpenAI's Responses API.
    case 'openrouter':
      return createOpenAI({ apiKey, baseURL: baseURL ?? PROVIDER_KIND_META.openrouter.defaultBaseUrl }).chat(config.modelId)
    default: {
      const unhandled: never = config.kind
      throw new Error(`Unhandled provider kind ${String(unhandled)}`)
    }
  }
}

export interface ResolvedAgent extends ResolvedModel {
  agent: Agent
  billing: Billing
  backupAgent: Agent | null
  backup: BackupState
  /** The agent that actually answered: the backup once it took over. */
  answered(): { agent: Agent; spec: string; billing: Billing }
  /** Ends any engine turn left paused. Call when the request finishes or stops. */
  release(): Promise<void>
}

function notConfigured(message = 'No agent is set up. Add one in Settings.') {
  return createError({ statusCode: 409, statusMessage: 'llm_not_configured', message, data: { code: 'llm_not_configured' } })
}

interface Built { model: LanguageModelV2; spec: string; billing: Billing; release: () => Promise<void> }

/** An API model with the agent's own instructions added to the job's system prompt. */
function withInstructions(model: LanguageModelV2, instructions: string): LanguageModelV2 {
  const extra = instructions.trim()
  if (!extra) return model
  const add = (o: LanguageModelV2CallOptions): LanguageModelV2CallOptions => {
    const hasSystem = o.prompt.some(m => m.role === 'system')
    const prompt = hasSystem
      ? o.prompt.map((m, i) => m.role === 'system' && o.prompt.findIndex(x => x.role === 'system') === i ? { ...m, content: `${m.content}\n\n${extra}` } : m)
      : [{ role: 'system' as const, content: extra }, ...o.prompt]
    return { ...o, prompt }
  }
  return {
    specificationVersion: 'v2',
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doGenerate: o => model.doGenerate(add(o)),
    doStream: o => model.doStream(add(o)),
  }
}

/** Whether an agent with this access may call the tool. */
export function accessAllows(access: Agent['toolAccess'], toolName: string): boolean {
  return access === 'full' || (access === 'read' && !TRADING_TOOLS.has(toolName))
}

async function buildAgentModel(agent: Agent, job: Job): Promise<Built> {
  if (agent.engine === 'api') {
    const conn = agent.providerId ? await getProviderConnection(agent.providerId) : null
    if (!conn) throw notConfigured(`The provider for agent ${agent.name} no longer exists. Edit the agent in Settings.`)
    return {
      model: withInstructions(buildLanguageModel({ ...conn, modelId: agent.modelId }), agent.instructions),
      spec: modelSpec(conn.kind, agent.modelId),
      billing: 'api',
      release: async () => {},
    }
  }
  const model = new RunnerLanguageModel({
    engine: agent.engine,
    modelId: agent.modelId,
    effort: agent.effort,
    instructions: agent.instructions,
    // A brief may only cite evidence the app fetched, so the engine's own search stays off.
    webSearch: agent.webSearch && job !== 'brief',
    turnClass: TURN_CLASS[job],
  })
  return { model, spec: `${agent.engine}/${agent.modelId}`, billing: 'plan', release: () => model.release() }
}

const TURN_CLASS: Record<Job, TurnClass> = {
  chat: 'chat', strategy: 'chat', risk: 'chat', debate_deep: 'debate', debate_fast: 'debate',
  // Background work: it waits for a slot instead of competing with chat.
  brief: 'debate',
  small: 'small',
}

/**
 * The model for one job, or for an explicit agent (a chat's own pick). One
 * call per request: the returned model keeps per-request state.
 */
export async function resolveAgent(job: Job, opts: { agentId?: string | null } = {}): Promise<ResolvedAgent> {
  let agent = opts.agentId && /^[0-9a-f-]{36}$/i.test(opts.agentId) ? await getAgent(opts.agentId) : null
  if (!agent) {
    let jobs = await getJobAssignments()
    if (!jobs) {
      await ensureAgentsMigrated()
      jobs = await getJobAssignments()
    }
    if (!jobs) throw notConfigured()
    agent = await getAgent(jobs[job])
  }
  if (!agent) throw notConfigured()
  const primary = await buildAgentModel(agent, job)
  const backupAgent = agent.backupAgentId ? await getAgent(agent.backupAgentId) : null
  const backupBuilt = backupAgent ? await buildAgentModel(backupAgent, job) : null
  const backup: BackupState = { used: false, reason: null }
  const model = backupBuilt && backupAgent
    ? withBackup(primary.model, backupBuilt.model, backup, name => accessAllows(backupAgent.toolAccess, name))
    : primary.model
  const self = agent
  return {
    model,
    spec: primary.spec,
    providerKind: agent.engine === 'api' ? primary.spec.split('/')[0] as ProviderKind : agent.engine,
    modelId: agent.modelId,
    agent,
    billing: primary.billing,
    backupAgent,
    backup,
    answered: () => backup.used && backupAgent && backupBuilt
      ? { agent: backupAgent, spec: backupBuilt.spec, billing: backupBuilt.billing }
      : { agent: self, spec: primary.spec, billing: primary.billing },
    release: async () => {
      await Promise.all([primary.release(), backupBuilt?.release()])
    },
  }
}

/** For callers that still think in the two old roles. */
export function resolveModel(role: ModelRole): Promise<ResolvedAgent> {
  return resolveAgent(role === 'chat' ? 'chat' : 'small')
}

/**
 * DeepSeek's whole current lineup runs in thinking mode, and thinking mode
 * rejects a forced `tool_choice` with a hard 400 ("Thinking mode does not
 * support this tool_choice") that aborts the entire stream — so every slash
 * command dies while plain chat still works.
 *
 * Verified against the live API 2026-09-05: `GET /models` lists only
 * deepseek-v4-pro, deepseek-v4-flash and deepseek-v4-flash-vision-exp, and all
 * of them reject a forced tool_choice. The same models behind a gateway
 * (OpenRouter, a local proxy) behave the same, so the model id is checked too.
 *
 * The caller's fallback is `tool_choice: "auto"` plus the dispatch directive
 * naming the tool and its arguments, which these models do honour: the
 * dispatch survives, only its determinism is lost.
 */
export function supportsForcedToolChoice(model: Pick<ResolvedModel, 'providerKind' | 'modelId'>): boolean {
  // Claude Code and Codex run their own tool loop; a forced first tool cannot be passed through.
  if (model.providerKind === 'claude-code' || model.providerKind === 'codex') return false
  return model.providerKind !== 'deepseek' && !model.modelId.toLowerCase().includes('deepseek')
}
