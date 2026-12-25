import { createError, defineEventHandler, readBody } from 'h3'
import { convertToModelMessages, createUIMessageStream, stepCountIs, streamText } from 'ai'
import {
  appendMessages,
  createThread,
  getOwnerId,
  getThread,
  keepThrough,
  setThreadAgent,
  titleFromText,
} from '../db/repo'
import { getApiClient } from '../llm/http'
import { getGhostfolioStatus, getGhostfolioTools, warmGhostfolio, type GhostfolioStatus } from '../llm/mcp'
import { buildSystemPrompt } from '../llm/chat-context'
import { loadChatPromptInputs, type ChatPromptInputs } from '../lib/prompts/chat-runtime'
import { getAgent, getJobAssignments } from '../lib/agents'
import { resolveAgent, supportsForcedToolChoice } from '../llm/model'
import { toolsFor } from '../llm/tool-access'
import { makeTools } from '../llm/tools'
import { TOOL_CATALOG, buildToolGuide, isToolsGuideCommand, TOOLS_GUIDE_INTRO } from '../llm/tool-catalog'
import { TOOL_GUIDE_PART_TYPE } from '../../types/tool-guide'
import { settleStoppedParts, stopOnAbort } from '../llm/chat-stop'
import { resolveMaxSteps } from '../llm/chat-steps'
import { watchReplyEnding } from '../llm/chat-ending'
import { ChatStreamBusyError, chatSseResponse, chatStreams } from '../lib/chat-streams'
import { within } from '../lib/within'
import { chatPresence } from '../lib/chat-presence'
import { appPublicUrl, enqueueNotificationSafely } from '../lib/notifications'
import { chatReplyMessage } from '../lib/notifications-messages'
import { trimHistory } from '../llm/chat-history'
import { listMemories } from '../lib/chat-memory'
import { rememberFromTurn } from '../lib/chat-memory-extract'

interface ChatBody {
  messages?: Array<{ id?: string; role: string; parts?: unknown[]; [k: string]: unknown }>
  // Client passes the active thread id when continuing a conversation.
  // Omitted on the first message of a new chat — server creates a thread
  // and returns the id in the X-Chat-Id response header, sent before any
  // model work starts, so the UI can route to it.
  chatId?: string
  // Max agentic steps (model generations) for this turn. Client-controlled so
  // the user can raise it for deep multi-tool work; defaults to 30 server-side.
  maxSteps?: number
  // The client's id for this send, so Stop can reach it before the client
  // knows the thread or before the generation has started.
  requestId?: string
  // The agent picked for this chat. Omitted: the chat's saved agent, else the chat job's.
  agentId?: string | null
}

export default defineEventHandler(async (event) => {
  const body = await readBody<ChatBody>(event)
  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    throw createError({ statusCode: 400, statusMessage: 'messages must be a non-empty array' })
  }
  const newestUser = [...body.messages].reverse().find(m => m.role === 'user')
  const newestUserText = extractText(newestUser?.parts as unknown[] | undefined)
  const ownerId = await getOwnerId()

  // Resolve thread: validate provided id OR create one from the first user message.
  let threadId = body.chatId
  const existing = threadId ? await getThread(ownerId, threadId) : null
  if (!existing) threadId = undefined
  const pickedAgent = typeof body.agentId === 'string' && UUID.test(body.agentId) ? body.agentId : null
  // /tools is answered from the tool catalog, with no model: it works even
  // when no provider is configured, and costs nothing.
  const agentId = pickedAgent ?? existing?.agentId ?? null
  const resolved = isToolsGuideCommand(newestUserText)
    ? null
    : await resolveAgent('chat', { agentId })
  if (!threadId) {
    const title = titleFromText(newestUserText || 'New chat')
    threadId = await createThread(ownerId, title)
    // A short name from the quick model replaces the truncated question,
    // alongside the reply. /tools is not a question worth naming.
    if (resolved && newestUserText) {
      const named = threadId
      void import('../lib/chat-title').then(m => m.nameThread(named, newestUserText, title))
    }
  }

  const thread = threadId
  if (pickedAgent && resolved && existing?.agentId !== resolved.agent.id) await setThreadAgent(thread, resolved.agent.id)

  const recordUsage = async (usage: { inputTokens?: number; outputTokens?: number }) => {
    if (!resolved) return
    const { recordUsageSafely } = await import('../lib/llm-cost')
    const answered = resolved.answered()
    await recordUsageSafely({
      source: 'chat',
      modelSpec: answered.spec,
      billing: answered.billing,
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
    })
  }
  // Summed per step and recorded once however the reply ends. When a later
  // step fails, streamText's totalUsage reads 0 although the finished steps
  // were billed, so the outer stream's finish records what was counted.
  const spent = { inputTokens: 0, outputTokens: 0 }
  let recorded = false
  const recordSpent = async () => {
    if (recorded) return
    recorded = true
    // Stopped before the model was called: nothing was billed.
    if (spent.inputTokens === 0 && spent.outputTokens === 0) return
    await recordUsage(spent)
  }
  // The model stream's error reaches this handler again from the outer
  // stream, already described; keep the first description.
  let failure: string | null = null
  const onError = (error: unknown) => {
    failure ??= describeStreamError(error)
    return failure
  }

  try {
    chatStreams.start(thread, abortSignal => createUIMessageStream({
      execute: async ({ writer }) => {
        // Saved here, once the thread is reserved, so a send refused as busy
        // leaves no question behind. Still before any model work, so it
        // survives a refresh during streaming. A retry resends the question;
        // it is saved already unless its first send never reached us, and
        // the failed reply saved after it is dropped.
        if (newestUser && (!newestUser.id || !await keepThrough(thread, { ...newestUser, id: newestUser.id }))) {
          await appendMessages(thread, [newestUser])
        }
        // Stop pressed before the model was called: end as stopped without calling it.
        const stoppedEarly = () => {
          if (abortSignal.aborted) writer.write({ type: 'abort' })
          return abortSignal.aborted
        }
        if (stoppedEarly()) return
        const discovery = warmGhostfolio().then(() => within(
          Promise.all([getGhostfolioTools(), getGhostfolioStatus()]),
          MCP_PREP_MS,
          [{}, 'failing'] as [Awaited<ReturnType<typeof getGhostfolioTools>>, GhostfolioStatus],
        ))
        if (!resolved) {
          const [[ghostfolioTools, ghostfolio], agent] = await Promise.all([discovery, guideAgent(agentId)])
          const available = new Set(agent
            ? Object.keys(toolsFor(agent.toolAccess, { ...makeTools(getApiClient()), ...ghostfolioTools }))
            : [...Object.keys(TOOL_CATALOG), ...Object.keys(ghostfolioTools)])
          const intro = !agent
            ? 'These are the app’s capabilities. Choose an agent to see which tools it can use.'
            : available.size ? TOOLS_GUIDE_INTRO : 'This agent has no tool access. You can still use /tools to check access.'
          writer.write({ type: 'start' })
          writer.write({ type: 'text-start', id: 'tool-guide-intro' })
          writer.write({ type: 'text-delta', id: 'tool-guide-intro', delta: intro })
          writer.write({ type: 'text-end', id: 'tool-guide-intro' })
          writer.write({ type: TOOL_GUIDE_PART_TYPE, data: buildToolGuide({ ghostfolio, available }) })
          writer.write({ type: 'finish', finishReason: 'stop' })
          return
        }
        const client = getApiClient()
        const [[ghostfolioTools, ghostfolioStatus], recallContext, promptParts, memories] = await Promise.all([
          discovery,
          buildRecall(ownerId, newestUserText),
          // Missing parts fall back to the default text, without the current time.
          within<Partial<ChatPromptInputs>>(loadChatPromptInputs(), PROMPT_PREP_MS, {}),
          loadMemories(ownerId),
        ])
        const tools = stopOnAbort(toolsFor(resolved.agent.toolAccess, { ...makeTools(client, { event, latestUserText: newestUserText, latestUserMessageId: newestUser?.id }), ...ghostfolioTools }))

        const modelMessages = trimHistory(await convertToModelMessages(
          body.messages as Parameters<typeof convertToModelMessages>[0],
          { ignoreIncompleteToolCalls: true },
        ))

        if (stoppedEarly()) return

        const { slashDispatch, stepToolChoice } = await import('../llm/research/dispatch')
        const dispatch = slashDispatch(newestUserText)
        if (dispatch && !Object.hasOwn(tools, dispatch.toolName)) {
          writer.write({ type: 'start' })
          writer.write({ type: 'text-start', id: 'unavailable' })
          writer.write({ type: 'text-delta', id: 'unavailable', delta: 'The selected agent lacks access to the tool for this command. Choose another agent or check its tool permissions in Settings.' })
          writer.write({ type: 'text-end', id: 'unavailable' })
          writer.write({ type: 'finish', finishReason: 'stop' })
          return
        }
        const basePrompt = buildSystemPrompt(ghostfolioStatus, recallContext, { ...promptParts, memories })
        const systemPrompt = dispatch ? `${basePrompt}\n\n${dispatch.directive}` : basePrompt

        const maxSteps = resolveMaxSteps(body.maxSteps)
        const result = streamText({
          model: resolved.model,
          system: systemPrompt,
          messages: modelMessages,
          tools,
          abortSignal,
          stopWhen: stepCountIs(maxSteps),
          // Only pin the tool when the model accepts a forced tool_choice. DeepSeek's
          // thinking-mode models reject it with a 400 that aborts the entire stream,
          // so every slash command would fail; there the dispatch directive in the
          // system prompt carries the dispatch on its own.
          ...(dispatch && supportsForcedToolChoice(resolved)
            ? {
                prepareStep: ({ stepNumber }: { stepNumber: number }) => {
                  const tc = stepToolChoice(dispatch.toolName, stepNumber)
                  return tc === 'auto'
                    ? { toolChoice: 'auto' as const }
                    : { toolChoice: { type: 'tool' as const, toolName: dispatch.toolName as Extract<keyof typeof tools, string> } }
                },
              }
            : {}),
          onStepFinish: ({ usage }) => {
            spent.inputTokens += usage.inputTokens ?? 0
            spent.outputTokens += usage.outputTokens ?? 0
          },
          onFinish: recordSpent,
          onAbort: recordSpent,
        })
        const replyEnding = watchReplyEnding(maxSteps)
        writer.merge(result.toUIMessageStream({
          onError,
          messageMetadata: ({ part }) => {
            const ending = replyEnding(part)
            if (part.type !== 'start' && part.type !== 'finish') return ending
            // Which agent wrote the reply; on finish, also whether its backup did.
            const answered = resolved.answered()
            return {
              ...ending,
              agent: answered.agent.name,
              ...(resolved.backup.used ? { viaBackup: { for: resolved.agent.name, reason: resolved.backup.reason?.message ?? '' } } : {}),
            }
          },
        }))
      },
      onError,
      onFinish: async ({ responseMessage, isAborted }) => {
        // An engine turn left paused (step limit, Stop) is ended here.
        await resolved?.release()
        await recordSpent()
        // A reply that ended early says so on reload, where the live error is gone.
        const ending = isAborted ? { stopped: true } : failure ? { error: failure } : null
        const saved = ending
          ? {
              ...responseMessage,
              parts: isAborted ? settleStoppedParts(responseMessage.parts) : responseMessage.parts,
              metadata: { ...(responseMessage.metadata ?? {}), ...ending },
            }
          : responseMessage
        // A reply that failed or was stopped before its first chunk is saved
        // with no parts, so a reload shows why instead of an unanswered question.
        if (ending || saved.parts.length > 0) await appendMessages(thread, [saved])
        if (!isAborted && chatPresence.shouldNotify(thread, new Date())) await notifyReply(ownerId, thread, saved)
        // Not awaited: the stream closes without waiting for the extraction call.
        if (resolved && !isAborted) {
          void rememberFromTurn({ ownerId, userText: newestUserText, priorAssistantText: replyBefore(body.messages ?? [], newestUser) })
        }
      },
    }), { requestId: typeof body.requestId === 'string' ? body.requestId : undefined })
  } catch (err) {
    if (err instanceof ChatStreamBusyError) throw busy()
    throw err
  }

  // The chat-id round-trip: tell the client which thread we wrote to so it can
  // update its URL and refresh the conversation list.
  return chatSseResponse(chatStreams.subscribe(thread)!, {
    headers: { 'X-Chat-Id': thread, 'Access-Control-Expose-Headers': 'X-Chat-Id' },
  })
})

/** Push-only "reply ready" for a chat nobody is looking at. Never throws into the save. */
async function notifyReply(ownerId: string, threadId: string, reply: { id: string; parts: ReadonlyArray<unknown>; metadata?: unknown }) {
  try {
    const title = (await getThread(ownerId, threadId))?.title ?? null
    const meta = reply.metadata && typeof reply.metadata === 'object' ? reply.metadata as { error?: unknown } : {}
    await enqueueNotificationSafely(chatReplyMessage({
      threadId,
      messageId: reply.id,
      title,
      text: lastText(reply.parts),
      error: typeof meta.error === 'string' ? meta.error : null,
    }, appPublicUrl()))
  }
  catch (err) {
    console.error('[chat] reply notification failed', err instanceof Error ? err.message : err)
  }
}

/** The answer is the last text part; earlier ones are narration between tool calls. */
function lastText(parts: ReadonlyArray<unknown>): string {
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]
    if (p && typeof p === 'object' && (p as { type?: string }).type === 'text') {
      const text = String((p as { text?: string }).text ?? '').trim()
      if (text) return text
    }
  }
  return ''
}

/** The assistant's answer the newest user message replies to, or '' on a first message. */
function replyBefore(messages: NonNullable<ChatBody['messages']>, newestUser: NonNullable<ChatBody['messages']>[number] | undefined): string {
  const upTo = newestUser ? messages.lastIndexOf(newestUser) : messages.length
  const prior = messages.slice(0, upTo).reverse().find(m => m.role === 'assistant')
  return lastText(prior?.parts ?? [])
}

// A slow Ghostfolio or watchlist must not hold up the reply. mcp.ts bounds the
// connect; this also covers listing tools on a server that accepted the
// connection and then went quiet.
const MCP_PREP_MS = 3_000
const RECALL_MS = 800
const PROMPT_PREP_MS = 2_000
const MEMORY_MS = 2_000

// Surface recent research runs for tickers in the user's latest message so the
// model references the agents' prior assessment. Best-effort.
async function buildRecall(userId: string, text: string): Promise<string> {
  try {
    const { buildRecallContext } = await import('../llm/recall')
    return await within(buildRecallContext({ userId, text }), RECALL_MS, '')
  } catch (err) {
    console.error('[chat] recall build failed', err)
    return ''
  }
}

/** The owner's saved memories for the system prompt. A reply without them beats no reply. */
function loadMemories(ownerId: string): Promise<string[]> {
  const read = listMemories(ownerId)
    .then(memories => memories.map(m => m.content))
    .catch((err: unknown) => {
      console.error('[chat] memories unreadable; replying without them', err)
      return []
    })
  return within(read, MEMORY_MS, [])
}

async function guideAgent(id: string | null) {
  const selected = id ? await getAgent(id) : null
  if (selected) return selected
  const jobs = await getJobAssignments()
  return jobs ? getAgent(jobs.chat) : null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function busy() {
  return createError({ statusCode: 409, statusMessage: 'a reply is still in progress on this chat', data: { code: 'chat_busy' } })
}

// Forward the failure into the stream as a visible message. Without this,
// an error mid-stream (e.g. context-window overflow on a long conversation)
// ends the stream silently and the chat just "stops". Surface it instead.
function describeStreamError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  console.error('[chat] stream error', message)
  return `The assistant stopped early: ${message}`
}

function extractText(parts: unknown[] | undefined): string {
  if (!parts) return ''
  for (const p of parts) {
    if (p && typeof p === 'object' && (p as { type?: string }).type === 'text') {
      return String((p as { text?: string }).text ?? '')
    }
  }
  return ''
}
