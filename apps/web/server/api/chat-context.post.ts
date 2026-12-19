import { convertToModelMessages } from 'ai'
import { buildSystemPrompt, estimateChatInputTokens } from '../llm/chat-context'
import { loadChatPromptInputs } from '../lib/prompts/chat-runtime'
import { getApiClient } from '../llm/http'
import { getGhostfolioStatus, getGhostfolioTools } from '../llm/mcp'
import { getModelInfo, resolveAgent } from '../llm/model'
import { toolsFor } from '../llm/tool-access'
import { getThread } from '../db/repo'
import { makeTools } from '../llm/tools'
import { getOwnerId } from '../db/repo'
import { listMemories } from '../lib/chat-memory'

interface ChatContextBody {
  messages?: Array<{ id?: string; role: string; parts?: unknown[]; [k: string]: unknown }>
  chatId?: string
  agentId?: string | null
}

export default defineEventHandler(async (event) => {
  const body = await readBody<ChatContextBody>(event)
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const thread = typeof body?.chatId === 'string' ? await getThread(await getOwnerId(), body.chatId).catch(() => null) : null
  const agentId = typeof body?.agentId === 'string' ? body.agentId : thread?.agentId ?? null
  const resolved = await resolveAgent('chat', { agentId })
  const model = getModelInfo(resolved)
  const [ghostfolioStatus, ghostfolioTools, promptParts, memories] = await Promise.all([
    getGhostfolioStatus(),
    getGhostfolioTools(),
    loadChatPromptInputs(),
    getOwnerId().then(listMemories).then(ms => ms.map(m => m.content)).catch(() => []),
  ])
  const modelMessages = messages.length
    ? await convertToModelMessages(messages as Parameters<typeof convertToModelMessages>[0])
    : []
  const tools = toolsFor(resolved.agent.toolAccess, { ...makeTools(getApiClient(), event), ...ghostfolioTools })
  const estimate = estimateChatInputTokens({
    system: buildSystemPrompt(ghostfolioStatus, undefined, { ...promptParts, memories }),
    modelMessages,
    toolNames: Object.keys(tools),
  })
  const estimatedTotalTokens = estimate.totalInputTokens + model.outputReserve
  const remainingTokens = Math.max(0, model.contextWindow - estimatedTotalTokens)
  const usagePct = model.contextWindow > 0 ? estimatedTotalTokens / model.contextWindow : 0
  const status = usagePct >= 0.9 ? 'critical' : usagePct >= 0.7 ? 'warn' : 'ok'

  return {
    modelSpec: model.spec,
    provider: model.provider,
    modelId: model.modelId,
    contextWindow: model.contextWindow,
    contextWindowSource: model.contextWindowSource,
    estimatedInputTokens: estimate.totalInputTokens,
    outputReserveTokens: model.outputReserve,
    estimatedTotalTokens,
    remainingTokens,
    usagePct,
    status,
    approximate: true,
    breakdown: {
      systemTokens: estimate.systemTokens,
      messageTokens: estimate.messageTokens,
      toolSchemaTokens: estimate.toolSchemaTokens,
    },
  }
})
