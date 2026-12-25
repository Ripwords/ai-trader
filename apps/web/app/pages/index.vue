<script setup lang="ts">
/* Hallmark · genre: modern-minimal · macrostructure: conversation + composer · design-system: design.md · designed-as-app */
import { DefaultChatTransport, generateId, type UIMessage } from 'ai'
import { Chat } from '@ai-sdk/vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  getToolName,
  isReasoningUIPart,
  isTextUIPart,
  isToolUIPart,
} from 'ai'
import { isPartStreaming, isToolStreaming } from '@nuxt/ui/utils/ai'
import { useMediaQuery } from '@vueuse/core'
import { BorderBeam } from 'vue-border-beam'
import { changedWatchlist, copyableText, editTarget } from '../lib/chat-actions'
import { requestRunNotificationPermission } from '../lib/notify'
import { useChatPresence } from '../composables/useChatPresence'
import { afterRequest, endedWithoutFinish, followRunningReply, interruptionOf, reattach, recoverReply, replyEnding } from '../lib/chat-recovery'
import { createChatFetch } from '../lib/chat-transport'
import { Comark, warmComark } from '../lib/comark'
import { latestLoad, leaveToolOutputsRaw } from '../lib/thread-load'
import { buildMirrorStyle, cycleIndex, filterCommandPalette, splitSlashHighlight, type PaletteItem } from '../lib/slash'
import { DEFAULT_SUGGESTIONS } from '../../server/lib/chat-suggestions'
import { dayPart, type DayPart } from '../utils/greeting'
import type { Agent, JobAssignments } from '../../types/agent-config'

definePageMeta({ title: 'chat' })

const input = ref('')
const route = useRoute()
const router = useRouter()

// Max agentic steps (model turns) per message. Higher = the assistant can chain
// more tool calls before it must produce a final answer; keeps long multi-tool
// conversations from stopping early. Persisted locally; sent to /api/chat.
const MAX_STEPS_MIN = 1
const MAX_STEPS_MAX = 100
const DEFAULT_MAX_STEPS = 30
const maxSteps = ref(DEFAULT_MAX_STEPS)

// The agent this chat talks to. Null: the chat's saved agent, else the chat job's.
const { data: agentSettings } = useFetch<{ agents: Agent[]; jobs: JobAssignments | null }>('/api/settings/agents', { key: 'agents' })
const chatAgentId = ref<string | null>(null)
const agentItems = computed(() => (agentSettings.value?.agents ?? []).map(a => ({ label: a.name, value: a.id })))
const shownAgentId = computed(() => chatAgentId.value ?? agentSettings.value?.jobs?.chat)
function pickAgent(id: string): void {
  chatAgentId.value = id
  scheduleContextEstimate(0)
}
/** Who wrote a reply, and whether a backup answered for the chat's agent. */
function replyAgent(message: UIMessage): string | null {
  const meta = message.metadata as { agent?: unknown; viaBackup?: { for?: unknown } } | undefined
  if (!meta || typeof meta.agent !== 'string') return null
  return meta.viaBackup && typeof meta.viaBackup.for === 'string'
    ? `${meta.agent}, as backup for ${meta.viaBackup.for}`
    : meta.agent
}
onMounted(() => {
  const saved = Number(localStorage.getItem('chat:maxSteps'))
  if (Number.isFinite(saved) && saved >= MAX_STEPS_MIN && saved <= MAX_STEPS_MAX) {
    maxSteps.value = saved
  }
})
watch(maxSteps, (v) => {
  const clamped = Math.min(MAX_STEPS_MAX, Math.max(MAX_STEPS_MIN, Math.round(v || DEFAULT_MAX_STEPS)))
  if (clamped !== v) {
    maxSteps.value = clamped
    return
  }
  localStorage.setItem('chat:maxSteps', String(clamped))
})
function bumpMaxSteps(delta: number) {
  maxSteps.value = Math.min(MAX_STEPS_MAX, Math.max(MAX_STEPS_MIN, maxSteps.value + delta))
}

// The full hint is three lines of text on a phone, which grows the textarea to
// two rows and leaves it scrolling before a character is typed. The short form
// waits for mount: the server can't see the width, and hydration must match it.
const isNarrow = useMediaQuery('(max-width: 639px)')
const hydrated = ref(false)
onMounted(() => {
  hydrated.value = true
  void warmComark()
})
const promptPlaceholder = computed(() => (
  hydrated.value && isNarrow.value ? 'Ask anything…' : 'Show me NVDA daily, what\'s on my watchlist, any news on…'
))

// BorderBeam's ClientOnly fallback renders a second UChatPrompt, so both of
// these are consumed twice. Hoisted so the pair cannot drift apart.
// The send button grows to the 44px touch floor on phones, and the textarea's
// padding-end grows with it so text never runs under the button.
const PROMPT_UI = { body: '!pe-11 max-sm:!pe-14' }
const SUBMIT_UI = {
  base: '!absolute !bottom-0 !end-0 !size-8 max-sm:!size-11 !p-0 !rounded-md !bg-[var(--accent)] hover:!bg-[var(--color-brand-600)] !text-[var(--ink-0)] !inline-flex !items-center !justify-center',
  leadingIcon: '!size-4',
  trailingIcon: '!size-4',
}

const slashCommands = ref<PaletteItem[]>([])
const slashSuggestions = computed(() => filterCommandPalette(input.value, slashCommands.value))
const slashCommandNames = computed(() => slashCommands.value.map(c => c.name))
const slashActiveIndex = ref(0)
const slashDismissed = ref(false)
const slashOpen = computed(() => slashSuggestions.value.length > 0 && !slashDismissed.value)
async function ensureCommands() {
  if (slashCommands.value.length) return
  try {
    const r = await $fetch<{ commands: PaletteItem[] }>('/api/chat/commands')
    slashCommands.value = r.commands ?? []
  } catch { /* palette is optional */ }
  void nextTick(syncSlashMirror)
}
function applySlash(name: string) {
  input.value = `/${name} `
  slashDismissed.value = true
}
watch(input, (v) => {
  if (v.startsWith('/')) void ensureCommands()
  slashDismissed.value = false
  void nextTick(syncSlashMirror)
})
watch(slashSuggestions, (list) => {
  if (slashActiveIndex.value > list.length - 1) slashActiveIndex.value = 0
})

// Keyboard-driven palette: intercepted in the CAPTURE phase on the prompt
// wrapper so it fires before UChatPrompt's own textarea Enter handler (which
// would otherwise submit the message). stopPropagation prevents that submit.
function onPromptKeydown(e: KeyboardEvent) {
  if (!slashOpen.value) return
  const list = slashSuggestions.value
  switch (e.key) {
    case 'ArrowDown':
      slashActiveIndex.value = cycleIndex(slashActiveIndex.value, list.length, 1)
      e.preventDefault(); e.stopPropagation(); break
    case 'ArrowUp':
      slashActiveIndex.value = cycleIndex(slashActiveIndex.value, list.length, -1)
      e.preventDefault(); e.stopPropagation(); break
    case 'Tab':
    case 'Enter': {
      const pick = list[slashActiveIndex.value]
      if (pick) applySlash(pick.name)
      e.preventDefault(); e.stopPropagation(); break
    }
    case 'Escape':
      slashDismissed.value = true
      e.preventDefault(); e.stopPropagation(); break
  }
}

// --- Slash-command text highlighting --------------------------------------
// A <textarea> cannot colour a substring, so when the input starts with a
// recognised /command we hide the textarea's own glyphs (color: transparent,
// caret kept) and render a pixel-aligned mirror on top that paints the command
// token in the accent colour and the rest in the textarea's normal colour.
const promptWrap = ref<HTMLElement | null>(null)
const slashMirror = ref<HTMLElement | null>(null)
const slashHighlight = computed(() => splitSlashHighlight(input.value, slashCommandNames.value))
const mirrorStyle = ref<Record<string, string>>({ display: 'none' })
const inputFocused = ref(false)
let mirrorObserver: ResizeObserver | null = null

// The border beam is an idle-only cue: it plays only when the input is neither
// focused nor showing a command highlight, so it never competes with the focus
// ring or the highlighted command.
const beamActive = computed(() => !slashHighlight.value.cmd && !inputFocused.value)

function findTextarea(): HTMLTextAreaElement | null {
  return promptWrap.value?.querySelector('textarea') ?? null
}
function onInputFocus() { inputFocused.value = true }
function onInputBlur() { inputFocused.value = false }

function syncSlashMirror() {
  const mirror = slashMirror.value
  const ta = findTextarea()
  // Re-assert on every sync: BorderBeam's ClientOnly swap can replace the
  // textarea after onMounted, and the native spellcheck squiggle paints even
  // under transparent text while the highlight mirror is active.
  if (ta && ta.spellcheck) ta.spellcheck = false
  // Measure against .prompt-wrap directly — it is the positioned ancestor the
  // absolute mirror resolves against. mirror.offsetParent is null while the
  // mirror is still display:none (the state this sync is transitioning out
  // of), and any fallback element measures the wrong box.
  const host = promptWrap.value
  if (!mirror || !ta || !host || !slashHighlight.value.cmd) {
    mirrorStyle.value = { display: 'none' }
    return
  }
  mirrorStyle.value = buildMirrorStyle(
    ta.getBoundingClientRect(),
    host.getBoundingClientRect(),
    getComputedStyle(ta),
  )
  mirror.scrollTop = ta.scrollTop
}

onMounted(() => {
  const ta = findTextarea()
  if (ta && 'ResizeObserver' in window) {
    mirrorObserver = new ResizeObserver(() => syncSlashMirror())
    mirrorObserver.observe(ta)
    ta.addEventListener('scroll', syncSlashMirror, { passive: true })
  }
  if (ta) {
    inputFocused.value = document.activeElement === ta
    ta.addEventListener('focus', onInputFocus)
    ta.addEventListener('blur', onInputBlur)
    ta.spellcheck = false
  }
  window.addEventListener('resize', syncSlashMirror, { passive: true })
})

const chatId = ref<string | null>(typeof route.query.c === 'string' ? route.query.c : null)
useChatPresence(chatId)
const conversationsList = ref<{ refresh: () => Promise<void> } | null>(null)
const watchlistSidebar = ref<{ refresh: () => Promise<void> } | null>(null)

// The watchlist and conversation rail lives in the left column on desktop and
// inside the global drawer on phones. It moves via <Teleport :disabled>, which
// relocates the DOM node without remounting — so there is still exactly one
// ConversationsList holding `conversationsList`, and one WatchlistSidebar
// running the OpenD status poll. Two instances would leave the ref pointing at
// whichever mounted last and silently stop refreshing the other.
//
// Starts true so SSR and the pre-hydration paint render the rail in place;
// teleporting on the server would target a node that does not exist yet.
const isDesktop = ref(true)
let railQuery: MediaQueryList | null = null
function onRailQueryChange(e: MediaQueryListEvent): void { isDesktop.value = e.matches }
onMounted(async () => {
  railQuery = window.matchMedia('(min-width: 1024px)')
  // This page sits above AppShellDrawer in the layout, so it mounts first —
  // wait a tick for the drawer to create #shell-drawer-extra before enabling
  // the teleport that targets it.
  await nextTick()
  isDesktop.value = railQuery.matches
  railQuery.addEventListener('change', onRailQueryChange)
})
onBeforeUnmount(() => { railQuery?.removeEventListener('change', onRailQueryChange) })

const drawerOpen = useState('shell.drawerOpen', () => false)

interface ConversationMetadata {
  pinned: boolean
  archived: boolean
  summary?: string
  decisions: Array<{ id: string; title: string; note?: string; created_at: string }>
}

type ContextStatus = 'ok' | 'warn' | 'critical'

interface ChatContextInfo {
  modelSpec: string
  contextWindow: number
  contextWindowSource: 'env' | 'known' | 'fallback'
  estimatedInputTokens: number
  outputReserveTokens: number
  estimatedTotalTokens: number
  remainingTokens: number
  usagePct: number
  status: ContextStatus
  approximate: boolean
}

const contextInfo = ref<ChatContextInfo | null>(null)
const contextPending = ref(false)
const contextError = ref<string | null>(null)
const activeConversationMetadata = ref<ConversationMetadata | null>(null)
const conversationAction = ref<'summary' | 'decision' | ''>('')
const conversationMessage = ref('')
let contextTimer: ReturnType<typeof setTimeout> | null = null
let contextSeq = 0

// The server generates each reply detached from this page. A broken stream,
// a reload, or a second tab reattaches to it instead of asking again.
const settling = ref(false)
// The server refused a send because this thread is still generating a reply.
let refusedBusy = false
// `data.code` of the last failed chat request, e.g. llm_not_configured.
const requestErrorCode = ref<string | null>(null)
// The send in flight, so Stop reaches it before the server has started it
// or, on a new chat, before this page knows the thread.
let pendingRequest: string | null = null
// A stream followed while settling closed without a finish; reattach takes it.
let cutShort = false
function takeCutShort(): boolean {
  const was = cutShort
  cutShort = false
  return was
}

function adoptThread(id: string) {
  if (id === chatId.value) return
  chatId.value = id
  router.replace({ query: { ...route.query, c: id } })
  setTimeout(() => conversationsList.value?.refresh(), 250)
}

const chatFetch = createChatFetch({
  onChatId: adoptThread,
  onRequestError(error) {
    refusedBusy = error?.code === 'chat_busy'
    requestErrorCode.value = error?.code ?? null
  },
})

const chat = new Chat({
  transport: new DefaultChatTransport({
    api: '/api/chat',
    prepareSendMessagesRequest: ({ messages, body }) => {
      pendingRequest = generateId()
      return {
        body: { ...body, messages, chatId: chatId.value, maxSteps: maxSteps.value, requestId: pendingRequest, agentId: chatAgentId.value },
      }
    },
    prepareReconnectToStreamRequest: () => ({ api: `/api/chat/${chatId.value}/stream` }),
    fetch: chatFetch.fetch,
  }),
  onError(err) { console.error('chat error', err) },
  onFinish(ending) {
    pendingRequest = null
    // The server may have given a new thread a short title while it replied.
    void conversationsList.value?.refresh()
    if (changedWatchlist(ending.message)) void watchlistSidebar.value?.refresh()
    if (settling.value) {
      cutShort = endedWithoutFinish(ending)
      return
    }
    const next = afterRequest({ ...ending, error: chat.error, refusedBusy })
    if (next) void recoverAfterRequest(next)
  },
})
const llmNotConfigured = computed(() => !!chat.error && requestErrorCode.value === 'llm_not_configured')
const llmKeyUnreadable = computed(() => !!chat.error && requestErrorCode.value === 'llm_key_unreadable')

function whenOnline(): Promise<void> {
  if (navigator.onLine) return Promise.resolve()
  return new Promise(resolve => window.addEventListener('online', () => resolve(), { once: true }))
}

async function settle<T>(work: () => Promise<T>): Promise<T> {
  settling.value = true
  try {
    return await work()
  } finally {
    settling.value = false
  }
}

// Reloads the thread only while it is still the one on screen.
function reloadIfOpen(id: string) {
  return () => (id === chatId.value ? loadConversation(id) : Promise.resolve())
}

async function recoverAfterRequest(next: 'follow-running' | 'recover') {
  const id = chatId.value
  if (!id) return
  const reload = reloadIfOpen(id)
  await nextTick()
  if (next === 'follow-running') {
    refusedBusy = false
    const unsent = await settle(() => followRunningReply(chat, reload, takeCutShort))
    if (unsent) input.value = unsent
    return
  }
  await settle(() => recoverReply(chat, { reload, online: whenOnline, takeCutShort }))
}

async function openConversation(id: string | null) {
  await settle(async () => {
    await loadConversation(id)
    if (id && id === chatId.value) await reattach(chat, reloadIfOpen(id), takeCutShort)
  })
}

// Ends whatever this page is streaming: a send, or a reply it resumed.
function stopStreams() {
  void chat.stop()
  chatFetch.abortResume()
}

// Stop ends the generation on the server too; the saved partial reply, marked
// stopped, then replaces the one on screen. A send still "submitted" may not
// have reached the model or, on a new chat, told this page its thread yet, so
// it is stopped by its request id.
async function stopReply() {
  const requestId = chat.status === 'submitted' ? pendingRequest : null
  stopStreams()
  if (requestId) {
    const r = await $fetch<{ stopped: boolean; threadId?: string }>('/api/chat/stop', {
      method: 'POST',
      body: { requestId },
    }).catch(() => null)
    if (r?.threadId) adoptThread(r.threadId)
  }
  const id = chatId.value
  if (!id) return
  if (!requestId) await $fetch(`/api/chat/${id}/stop`, { method: 'POST' }).catch(() => {})
  if (id === chatId.value) await loadConversation(id)
}

// One button sends, stops and retries; Nuxt UI labels it "Send prompt" in every state.
const submitLabel = computed(() => {
  if (chat.status === 'submitted' || chat.status === 'streaming') return 'Stop reply'
  if (chat.status === 'error') return 'Retry'
  return 'Send prompt'
})

const interruption = computed(() => interruptionOf({
  status: chat.status,
  error: chat.error,
  messages: chat.messages,
  settling: settling.value,
}))
const interruptionText = computed(() => {
  const i = interruption.value
  if (!i) return ''
  if (i.kind === 'error') return i.message
  return i.kind === 'stopped'
    ? 'Reply stopped.'
    : 'This message has no reply. The reply may have been cut off by a restart.'
})
const copiedId = ref<string | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | undefined
async function copyMessage(message: UIMessage) {
  await navigator.clipboard.writeText(copyableText(message))
  copiedId.value = message.id
  clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => { copiedId.value = null }, 1500)
}
const isMessageStreaming = (message: UIMessage) =>
  chat.status !== 'ready' && chat.status !== 'error' && message.id === chat.messages.at(-1)?.id
const isLatestFinishedReply = (message: UIMessage) =>
  message.role === 'assistant' && message.id === chat.messages.at(-1)?.id && (chat.status === 'ready' || chat.status === 'error')

function confirmSearch(message: UIMessage, text: string) {
  if (!isLatestFinishedReply(message)) return
  chat.clearError()
  void chat.sendMessage({ text })
}

function retryReply() {
  chat.clearError()
  void chat.regenerate()
}

// Editing puts a question back in the composer; sending replaces it and every turn after it.
const editingId = ref<string | null>(null)
const canEdit = (message: UIMessage) =>
  message.role === 'user' && (chat.status === 'ready' || chat.status === 'error')
function startEdit(message: UIMessage) {
  editingId.value = message.id
  useExample(copyableText(message))
}
function cancelEdit() {
  editingId.value = null
  input.value = ''
}

const threadLoad = latestLoad()

async function loadConversation(id: string | null) {
  editingId.value = null
  if (!id) {
    threadLoad.cancel()
    chat.messages = []
    activeConversationMetadata.value = null
    chatAgentId.value = null
    scheduleContextEstimate(0)
    return
  }
  await threadLoad.run(async () => {
    const [thread] = await Promise.all([
      $fetch<{ metadata: ConversationMetadata; messages: UIMessage[]; thread?: { agentId?: string | null } }>(`/api/conversations/${id}`),
      warmComark(), // so the thread appears complete, not text by text
    ])
    return thread
  }, (r) => {
    leaveToolOutputsRaw(r.messages || [])
    chat.messages = (r.messages || []) as UIMessage[]
    activeConversationMetadata.value = r.metadata
    chatAgentId.value = r.thread?.agentId ?? null
    scheduleContextEstimate(0)
  }, (e) => {
    console.error('failed to load conversation', e)
    chat.messages = []
    activeConversationMetadata.value = null
    chatId.value = null
    const { c: _, ...rest1 } = route.query
    router.replace({ query: rest1 })
    scheduleContextEstimate(0)
  })
}

onMounted(async () => {
  // Other pages link here with ?ask= to start a chat on a topic. The question
  // is put in the box, not sent, so it can be edited first.
  const ask = typeof route.query.ask === 'string' ? route.query.ask.trim() : ''
  if (ask) {
    const { ask: _ask, c: _c, ...rest } = route.query
    chatId.value = null
    input.value = ask
    await router.replace({ query: rest })
    scheduleContextEstimate(0)
    return
  }
  if (chatId.value) await openConversation(chatId.value)
  else scheduleContextEstimate(0)
})

onBeforeUnmount(() => {
  threadLoad.cancel()
  if (contextTimer) clearTimeout(contextTimer)
  mirrorObserver?.disconnect()
  const ta = findTextarea()
  ta?.removeEventListener('scroll', syncSlashMirror)
  ta?.removeEventListener('focus', onInputFocus)
  ta?.removeEventListener('blur', onInputBlur)
  window.removeEventListener('resize', syncSlashMirror)
})

watch(() => route.query.c, async (next) => {
  const nextId = typeof next === 'string' ? next : null
  if (nextId === chatId.value) return
  // An in-flight stream keeps appending to chat.messages, so switching
  // threads without stopping it copies the old reply into the new thread.
  stopStreams()
  chatId.value = nextId
  await openConversation(nextId)
})

function startNewChat() {
  stopStreams()
  threadLoad.cancel()
  editingId.value = null
  chatId.value = null
  chat.messages = []
  activeConversationMetadata.value = null
  conversationMessage.value = ''
  const { c: _drop, ...rest } = route.query
  router.replace({ query: rest })
  scheduleContextEstimate(0)
  void refreshSuggestions()
  // Starting a fresh chat from the drawer leaves fullPath unchanged when there
  // was no ?c= to drop, so the drawer's route watcher would not fire.
  drawerOpen.value = false
}
function onSelectConversation(id: string) { router.push({ query: { ...route.query, c: id } }) }
function onConversationDeleted(id: string) { if (id === chatId.value) startNewChat() }
function onSubmit() {
  const text = input.value.trim()
  if (!text) return
  // Sending while a reply is still streaming opens a second concurrent
  // stream (and, on a fresh chat, a second thread).
  if (chat.status === 'submitted' || chat.status === 'streaming') return
  // The thread's history replaces the messages when it arrives, and would drop one sent before it.
  if (threadLoad.loading.value) return
  void requestRunNotificationPermission()
  const messageId = editTarget(chat.messages, editingId.value)
  editingId.value = null
  if (messageId) chat.clearError()
  chat.sendMessage(messageId ? { text, messageId } : { text })
  input.value = ''
}
function pickSuggestion(s: string) { input.value = s; onSubmit() }
// A /tools guide example or command goes into the composer for the user to
// edit and send, not straight to the model.
function useExample(text: string) {
  input.value = text
  void nextTick(() => {
    const ta = findTextarea()
    if (!ta) return
    ta.focus()
    ta.setSelectionRange(text.length, text.length)
  })
}
function onSelect(code: string) {
  input.value = `Show me ${code} daily`
  onSubmit()
  // Close mobile drawer if it was open when user picked a symbol from it
  drawerOpen.value = false
}

async function summarizeActiveConversation() {
  if (!chatId.value) return
  conversationAction.value = 'summary'
  conversationMessage.value = ''
  try {
    const r = await $fetch<{ metadata: ConversationMetadata; summary: string }>(`/api/conversations/${chatId.value}/summary`, {
      method: 'POST',
    })
    activeConversationMetadata.value = r.metadata
    conversationMessage.value = 'summary saved'
    await conversationsList.value?.refresh()
  } catch (e) {
    conversationMessage.value = e instanceof Error ? e.message : 'summary failed'
  } finally {
    conversationAction.value = ''
  }
}

async function recordActiveDecision() {
  if (!chatId.value) return
  conversationAction.value = 'decision'
  conversationMessage.value = ''
  try {
    const r = await $fetch<{ metadata: ConversationMetadata }>(`/api/conversations/${chatId.value}/decision`, {
      method: 'POST',
      body: {},
    })
    activeConversationMetadata.value = r.metadata
    conversationMessage.value = 'decision recorded'
    await conversationsList.value?.refresh()
  } catch (e) {
    conversationMessage.value = e instanceof Error ? e.message : 'decision failed'
  } finally {
    conversationAction.value = ''
  }
}

const hasMessages = computed(() => chat.messages.length > 0)

// The server cannot know the reader's local hour, so the greeting stays
// hidden until the client fills it in; rendering a guess would flash or
// mismatch on hydration.
const greetingPart = ref<DayPart | null>(null)
onMounted(() => { greetingPart.value = dayPart(new Date().getHours()) })

const detailsOpen = ref(false)
const hasMemory = computed(() => {
  const m = activeConversationMetadata.value
  return !!m && (!!m.summary || m.decisions.length > 0)
})

// Opening prompts come from the user's own watchlist, positions, and alerts.
// Client-only so the greeting paints first; the static list covers a failed
// fetch, and a fresh draw happens on every new chat.
const { data: suggestionData, error: suggestionError, refresh: refreshSuggestions } = useLazyFetch<{ suggestions: string[] }>(
  '/api/chat/suggestions',
  { server: false },
)
const suggestions = computed<readonly string[]>(() => {
  if (suggestionError.value) return DEFAULT_SUGGESTIONS
  return suggestionData.value?.suggestions ?? []
})

function getToolOutput(part: unknown): unknown { return (part as { output?: unknown })?.output }
function hasOutput(part: unknown): boolean { return (part as { state?: string })?.state === 'output-available' }
function getPartState(part: unknown): string | undefined { return (part as { state?: string })?.state }

async function refreshContextEstimate() {
  const seq = ++contextSeq
  contextPending.value = true
  contextError.value = null
  try {
    const info = await $fetch<ChatContextInfo>('/api/chat-context', {
      method: 'POST',
      body: { messages: chat.messages, chatId: chatId.value, agentId: chatAgentId.value },
    })
    if (seq !== contextSeq) return
    contextInfo.value = info
  } catch (e) {
    if (seq !== contextSeq) return
    contextError.value = e instanceof Error ? e.message : 'failed to estimate context'
  } finally {
    if (seq === contextSeq) contextPending.value = false
  }
}

function scheduleContextEstimate(delay = 350) {
  if (contextTimer) clearTimeout(contextTimer)
  contextTimer = setTimeout(() => {
    contextTimer = null
    void refreshContextEstimate()
  }, delay)
}

watch(
  () => chat.messages,
  () => scheduleContextEstimate(chat.status === 'ready' ? 350 : 900),
  // Every update replaces the message, so one level is enough. A full walk per
  // streamed word also visits every candle of every chart in the thread.
  { deep: 1 },
)

watch(
  () => chat.status,
  () => scheduleContextEstimate(chat.status === 'ready' ? 250 : 900),
)

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

const contextPct = computed(() => Math.min(100, Math.round((contextInfo.value?.usagePct ?? 0) * 100)))
const contextToneClass = computed(() => {
  if (contextInfo.value?.status === 'critical') return 'text-[var(--tape-down)]'
  if (contextInfo.value?.status === 'warn') return 'text-[var(--accent)]'
  return 'text-[var(--paper-2)]'
})
const contextBarClass = computed(() => {
  if (contextInfo.value?.status === 'critical') return 'bg-[var(--tape-down)]'
  if (contextInfo.value?.status === 'warn') return 'bg-[var(--accent)]'
  return 'bg-[var(--paper-2)]'
})
const contextNote = computed(() => {
  if (!contextInfo.value) return 'Estimating how much of the context window this chat uses.'
  const src = contextInfo.value.contextWindowSource === 'env' ? 'configured' : 'the model\'s default'
  return `Approximate tokens for this chat plus room for the reply, against ${src} context window.`
})
const activeToolNames = computed(() => {
  const names = new Set<string>()
  for (const message of chat.messages) {
    for (const part of message.parts ?? []) {
      if (!isToolUIPart(part)) continue
      if (getPartState(part) === 'output-error') continue
      if (isToolStreaming(part) || !hasOutput(part)) names.add(getToolName(part))
    }
  }
  return [...names]
})
const liveStatusText = computed(() => {
  if (activeToolNames.value.length > 0) {
    return activeToolNames.value.length === 1
      ? `running ${activeToolNames.value[0]}`
      : `running ${activeToolNames.value.length} tools`
  }
  if (chat.status === 'submitted') return 'waiting for model'
  if (chat.status === 'streaming') return 'streaming response'
  return ''
})
</script>

<template>
  <!-- Left rail on desktop, global drawer on phones. The Teleport moves the
       same instances between the two homes; see `isDesktop` in the script. -->
  <aside class="rail-desktop hidden lg:flex">
    <Teleport to="#shell-drawer-extra" :disabled="isDesktop">
      <div class="rail-body">
        <WatchlistSidebar ref="watchlistSidebar" class="!w-full !border-r-0 flex-1 min-h-0" @select="onSelect" />
        <div class="border-t hairline">
          <ConversationsList
            ref="conversationsList"
            :active-id="chatId"
            @select="onSelectConversation"
            @new="startNewChat"
            @deleted="onConversationDeleted"
          />
        </div>
      </div>
    </Teleport>
  </aside>

  <div class="chat-pane">
    <main class="flex-1 min-h-0 flex flex-col">
      <div
        v-if="!hasMessages"
        class="flex-1 flex flex-col items-center justify-center page-x max-w-2xl mx-auto text-center gap-10"
      >
        <div class="rise-in">
          <div
            class="text-4xl sm:text-5xl font-semibold tracking-tight text-[var(--paper-0)] leading-none"
            :class="{ invisible: !greetingPart }"
          >
            <template v-if="greetingPart">Good <span class="text-[var(--accent)]">{{ greetingPart }}</span></template>
            <template v-else>Hello</template>
          </div>
          <div class="font-mono text-sm uppercase tracking-[0.25em] text-[var(--paper-3)] mt-4">
            ask anything · charts, news, your portfolio
          </div>
          <div class="text-sm text-[var(--paper-3)] mt-2">
            Type <span class="font-mono text-[var(--paper-2)]">/tools</span> to see everything I can do.
          </div>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 w-full max-w-xl rise-in rise-2">
          <button
            v-for="s in suggestions"
            :key="s"
            class="text-left px-5 py-4 surface-1 hover:border-[var(--accent)] transition-colors group"
            @click="pickSuggestion(s)"
          >
            <span class="text-base font-medium text-[var(--paper-0)] group-hover:text-[var(--accent)]">{{ s }}</span>
          </button>
        </div>
      </div>

      <UChatMessages
        v-else
        :messages="chat.messages"
        :status="chat.status"
        should-auto-scroll
        class="flex-1 min-h-0 max-w-3xl mx-auto w-full page-x overflow-y-auto scroll-hidden"
      >
        <template #content="{ message }">
          <template v-for="(part, idx) in message.parts" :key="`${message.id}-${idx}`">
            <UChatReasoning
              v-if="isReasoningUIPart(part)"
              :text="part.text"
              :streaming="isPartStreaming(part)"
            >
              <Comark :markdown="part.text" :streaming="isPartStreaming(part)" class="*:first:mt-0 *:last:mb-0" />
            </UChatReasoning>

            <template v-else-if="isToolUIPart(part)">
              <ChartCard
                v-if="toolOutputOf(part, 'market_kline')?.bars"
                :code="toolOutputOf(part, 'market_kline')!.code"
                :ktype="toolOutputOf(part, 'market_kline')!.ktype"
                :bars="toolOutputOf(part, 'market_kline')!.bars"
              />
              <SearchConfirmationCard
                v-else-if="searchConfirmationOf(part)"
                :query="searchConfirmationOf(part)!"
                :current="isLatestFinishedReply(message)"
                @confirm="confirmSearch(message, $event)"
              />
              <NewsCard
                v-else-if="searchResultsOf(part)"
                :results="searchResultsOf(part)!"
              />
              <PortfolioCard
                v-else-if="toolOutputOf(part, 'trade_portfolio')?.positions"
                v-bind="toolOutputOf(part, 'trade_portfolio')!"
              />
              <PortfolioMptCard
                v-else-if="toolOutputOf(part, 'portfolio_mpt_analysis')"
                :analysis="toolOutputOf(part, 'portfolio_mpt_analysis')!"
              />
              <OrderCard
                v-else-if="toolOutputOf(part, 'trade_place_order')?.order_id"
                :result="toolOutputOf(part, 'trade_place_order')!"
              />
              <AgentsDebateCard
                v-else-if="toolOutputOf(part, 'agents_debate')"
                :output="getToolOutput(part)"
                :running="isToolStreaming(part)"
              />
              <ValuationCard
                v-else-if="toolOutputOf(part, 'value_stock')"
                :result="toolOutputOf(part, 'value_stock')!"
              />
              <TechnicalsCard
                v-else-if="toolOutputOf(part, 'technical_analysis')"
                :result="toolOutputOf(part, 'technical_analysis')!"
              />
              <ToolStatusCard
                v-else
                :tool-name="getToolName(part)"
                :state="getPartState(part)"
                :streaming="isToolStreaming(part)"
                :error-text="part.state === 'output-error' ? part.errorText : undefined"
              />
            </template>

            <ToolGuideCard
              v-else-if="toolGuideOf(part)"
              :guide="toolGuideOf(part)!"
              @use="useExample"
            />

            <template v-else-if="isTextUIPart(part)">
              <Comark
                v-if="message.role === 'assistant'"
                :markdown="part.text"
                :streaming="isPartStreaming(part)"
                class="*:first:mt-0 *:last:mb-0 prose-invert"
              />
              <p
                v-else-if="message.role === 'user'"
                class="whitespace-pre-wrap [overflow-wrap:anywhere] text-base leading-[1.6] text-[var(--paper-0)]"
              >{{ part.text }}</p>
            </template>
          </template>
          <p
            v-if="replyEnding(message) && message.id !== chat.messages.at(-1)?.id"
            class="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--paper-3)]"
          >
            {{ replyEnding(message)?.kind === 'stopped' ? 'stopped' : 'ended with an error' }}
          </p>
          <p
            v-if="message.role === 'assistant' && replyAgent(message) && agentItems.length > 1"
            class="text-sm text-[var(--paper-3)]"
            data-testid="reply-agent"
          >
            {{ replyAgent(message) }}
          </p>
        </template>
        <template #actions="{ message }">
          <template v-if="!isMessageStreaming(message)">
            <UTooltip v-if="copyableText(message)" :text="copiedId === message.id ? 'Copied' : 'Copy'">
              <UButton
                color="neutral"
                variant="ghost"
                :icon="copiedId === message.id ? 'i-lucide-check' : 'i-lucide-copy'"
                :aria-label="copiedId === message.id ? 'Copied' : 'Copy'"
                @click="copyMessage(message)"
              />
            </UTooltip>
            <UTooltip v-if="canEdit(message)" text="Edit">
              <UButton
                color="neutral"
                variant="ghost"
                icon="i-lucide-pencil"
                aria-label="Edit"
                @click="startEdit(message)"
              />
            </UTooltip>
            <UTooltip v-if="isLatestFinishedReply(message)" text="Retry">
              <UButton
                color="neutral"
                variant="ghost"
                icon="i-lucide-rotate-ccw"
                aria-label="Retry"
                @click="retryReply()"
              />
            </UTooltip>
          </template>
        </template>
      </UChatMessages>
      <div
        v-if="hasMessages && interruption"
        class="max-w-3xl mx-auto w-full page-x pb-3"
        data-testid="chat-interruption"
      >
        <div
          class="flex items-start justify-between gap-4 border hairline bg-[var(--ink-2)] px-3 py-2"
          :class="interruption.kind === 'error' ? 'border-[var(--tape-down)]' : ''"
        >
          <p class="min-w-0 text-sm text-[var(--paper-2)] break-words">{{ interruptionText }}</p>
          <UButton
            variant="ghost"
            color="neutral"
            size="sm"
            icon="i-lucide-rotate-ccw"
            class="tap shrink-0 min-h-8 font-mono text-[11px] lowercase"
            data-testid="chat-retry"
            @click="retryReply()"
          >
            retry
          </UButton>
        </div>
      </div>
    </main>

    <footer class="composer-footer page-x border-t hairline shrink-0">
      <div class="max-w-3xl mx-auto">
        <div class="mb-2 space-y-1">
          <div
            v-if="hasMemory"
            class="flex items-baseline gap-2 min-w-0 text-xs"
            data-testid="chat-memory"
          >
            <span class="label-eyebrow shrink-0">memory</span>
            <span v-if="activeConversationMetadata?.decisions.length" class="font-mono shrink-0 text-[var(--paper-2)]">
              {{ activeConversationMetadata.decisions.length }} decision{{ activeConversationMetadata.decisions.length === 1 ? '' : 's' }}
            </span>
            <span v-if="activeConversationMetadata?.summary" class="min-w-0 truncate text-[var(--paper-2)]">
              {{ activeConversationMetadata.summary }}
            </span>
          </div>

          <div class="flex items-center justify-between gap-3 font-mono text-[11px] lowercase text-[var(--paper-3)]">
            <span v-if="liveStatusText" class="flex min-w-0 items-center gap-2" role="status">
              <span class="size-2 rounded-full bg-[var(--accent)] dot-pulse shrink-0" aria-hidden="true" />
              <span class="truncate">{{ liveStatusText }}</span>
            </span>
            <span v-else />
            <ClientOnly>
              <USelect
                v-if="agentItems.length > 1"
                :model-value="shownAgentId ?? undefined"
                :items="agentItems"
                variant="ghost"
                class="shrink-0 ml-auto normal-case font-sans"
                aria-label="agent for this chat"
                data-testid="chat-agent-picker"
                @update:model-value="pickAgent($event)"
              />
            </ClientOnly>
            <button
              type="button"
              class="tap shrink-0 inline-flex items-center gap-1.5 min-h-8 hover:text-[var(--accent)]"
              :aria-expanded="detailsOpen"
              aria-controls="composer-details"
              data-testid="composer-details-toggle"
              @click="detailsOpen = !detailsOpen"
            >
              <span>details</span>
              <span v-if="contextError" class="text-[var(--tape-down)]">· context unavailable</span>
              <span v-else-if="contextInfo" :class="contextToneClass">· {{ contextPct }}% context</span>
              <UIcon
                name="i-lucide-chevron-down"
                class="size-3.5 transition-transform"
                :class="{ 'rotate-180': detailsOpen }"
                aria-hidden="true"
              />
            </button>
          </div>

          <div
            v-show="detailsOpen"
            id="composer-details"
            class="space-y-3 border hairline rounded-[var(--radius-sm)] bg-[var(--ink-2)] p-3 font-mono text-xs text-[var(--paper-3)]"
          >
            <div class="flex items-baseline justify-between gap-3 min-w-0">
              <span class="shrink-0">agent model</span>
              <span class="min-w-0 truncate text-[var(--paper-2)]">{{ contextInfo?.modelSpec ?? (contextError ? 'unknown' : 'loading…') }}</span>
            </div>

            <div>
              <div class="flex items-center justify-between gap-3">
                <span>steps</span>
                <span class="flex items-center gap-1">
                  <button
                    type="button"
                    class="step-btn hover:text-[var(--accent)] disabled:opacity-40"
                    :disabled="maxSteps <= MAX_STEPS_MIN"
                    aria-label="decrease max agentic steps"
                    @click="bumpMaxSteps(-5)"
                  ><UIcon name="i-lucide-minus" class="size-3.5" aria-hidden="true" /></button>
                  <input
                    v-model.number="maxSteps"
                    type="number"
                    :min="MAX_STEPS_MIN"
                    :max="MAX_STEPS_MAX"
                    class="step-input w-8 bg-transparent text-center text-[var(--paper-2)] outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
                    aria-label="max agentic steps per message"
                  >
                  <button
                    type="button"
                    class="step-btn hover:text-[var(--accent)] disabled:opacity-40"
                    :disabled="maxSteps >= MAX_STEPS_MAX"
                    aria-label="increase max agentic steps"
                    @click="bumpMaxSteps(5)"
                  ><UIcon name="i-lucide-plus" class="size-3.5" aria-hidden="true" /></button>
                </span>
              </div>
              <p class="mt-1 font-sans text-[11px] text-[var(--paper-3)]">
                Most model turns per message. Raise it for deep multi-tool research.
              </p>
            </div>

            <div>
              <div class="flex items-baseline justify-between gap-3">
                <span>context</span>
                <span v-if="contextError" class="text-[var(--tape-down)]">unavailable</span>
                <span v-else :class="contextToneClass">
                  {{ contextInfo ? `${formatTokens(contextInfo.estimatedTotalTokens)} / ${formatTokens(contextInfo.contextWindow)} (${contextPct}%)` : 'estimating' }}<span v-if="contextPending" class="text-[var(--paper-3)]">…</span>
                </span>
              </div>
              <template v-if="!contextError">
                <div class="mt-1.5 h-1 bg-[var(--ink-3)] rounded-sm overflow-hidden">
                  <div
                    class="h-full transition-[width] duration-300"
                    :class="contextBarClass"
                    :style="{ width: contextInfo ? `${contextPct}%` : '8%' }"
                  />
                </div>
                <p class="mt-1 font-sans text-[11px] text-[var(--paper-3)]">{{ contextNote }}</p>
              </template>
              <p v-else class="mt-1 font-sans text-[11px] text-[var(--paper-3)]">
                Couldn't estimate how much of the context window this chat uses.
              </p>
            </div>

            <div v-if="chatId" class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span>chat memory</span>
              <span class="flex items-center gap-1">
                <span v-if="conversationMessage" class="me-1 text-[var(--paper-2)]" role="status">{{ conversationMessage }}</span>
                <UButton
                  variant="ghost"
                  color="neutral"
                  size="xs"
                  class="tap font-mono text-[11px] lowercase"
                  :disabled="!!conversationAction"
                  @click="summarizeActiveConversation()"
                >
                  {{ conversationAction === 'summary' ? 'saving…' : 'summarize' }}
                </UButton>
                <UButton
                  variant="ghost"
                  color="neutral"
                  size="xs"
                  class="tap font-mono text-[11px] lowercase"
                  :disabled="!!conversationAction"
                  @click="recordActiveDecision()"
                >
                  {{ conversationAction === 'decision' ? 'saving…' : 'record decision' }}
                </UButton>
              </span>
            </div>
          </div>
        </div>
        <div
          ref="promptWrap"
          class="prompt-wrap"
          :class="{ 'slash-hl': slashHighlight.cmd }"
          @keydown.capture="onPromptKeydown"
        >
          <div v-if="slashOpen" class="slash-palette">
            <button
              v-for="(s, i) in slashSuggestions"
              :key="s.name"
              type="button"
              class="slash-item"
              :class="{ 'slash-item--active': i === slashActiveIndex }"
              @click="applySlash(s.name)"
              @mousemove="slashActiveIndex = i"
            >
              <span class="slash-name">/{{ s.name }}</span>
              <span class="slash-desc">{{ s.description }}</span>
            </button>
          </div>
          <div v-if="editingId" class="mb-2 flex items-center justify-between gap-3 text-sm text-[var(--paper-2)]" data-testid="chat-editing">
            <span>Editing your question. Sending replaces it and every reply after it.</span>
            <UButton color="neutral" variant="ghost" label="Cancel" @click="cancelEdit()" />
          </div>
          <p v-if="llmNotConfigured" class="mb-2 font-mono text-sm text-[var(--tape-down)]">
            No model provider is configured. <NuxtLink to="/settings" class="underline">Add one in Settings</NuxtLink>.
          </p>
          <p v-else-if="llmKeyUnreadable" class="mb-2 font-mono text-sm text-[var(--tape-down)]">
            The stored API key can't be decrypted because your server's encryption key changed.
            <NuxtLink to="/settings" class="underline">Re-enter it in Settings</NuxtLink>.
          </p>
          <!-- BorderBeam gates its render on onMounted, so it must be
               client-only to avoid a hydration mismatch. It wraps the input
               and traces an animated beam around its border. -->
          <ClientOnly>
            <BorderBeam
              size="md"
              color-variant="sunset"
              theme="dark"
              :duration="7"
              :border-radius="8"
              :active="beamActive"
              :strength="0.25"
              :brightness="0.7"
              :saturation="0.9"
              class="beam-frame"
            >
              <UChatPrompt
                v-model="input"
                :error="chat.error"
                :placeholder="promptPlaceholder"
                :ui="PROMPT_UI"
                @submit="onSubmit"
              >
                <UChatPromptSubmit
                  :status="chat.status"
                  color="neutral"
                  variant="solid"
                  :ui="SUBMIT_UI"
                  :aria-label="submitLabel"
                  @stop="stopReply()"
                  @reload="chat.regenerate()"
                />
              </UChatPrompt>
            </BorderBeam>
            <template #fallback>
              <UChatPrompt
                v-model="input"
                :error="chat.error"
                :placeholder="promptPlaceholder"
                :ui="PROMPT_UI"
                @submit="onSubmit"
              >
                <UChatPromptSubmit
                  :status="chat.status"
                  color="neutral"
                  variant="solid"
                  :ui="SUBMIT_UI"
                  :aria-label="submitLabel"
                  @stop="stopReply()"
                  @reload="chat.regenerate()"
                />
              </UChatPrompt>
            </template>
          </ClientOnly>
          <div
            v-show="slashHighlight.cmd"
            ref="slashMirror"
            class="slash-mirror"
            :style="mirrorStyle"
            aria-hidden="true"
          ><span class="mirror-cmd">{{ slashHighlight.cmd }}</span><span class="mirror-rest">{{ slashHighlight.rest }}</span></div>
        </div>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.rail-desktop {
  width: 300px;
  flex-shrink: 0;
  border-right: 1px solid var(--ink-line);
  flex-direction: column;
  height: 100%;
  background: var(--ink-0);
  position: relative;
  z-index: 10;
}

.rail-body {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.chat-pane {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  position: relative;
  z-index: 10;
}

.composer-footer {
  padding-top: 1rem;
  padding-bottom: calc(1rem + env(safe-area-inset-bottom));
}
@media (min-width: 640px) {
  .composer-footer {
    padding-top: 1.25rem;
    padding-bottom: calc(1.25rem + env(safe-area-inset-bottom));
  }
}

.step-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.5rem;
  height: 1.5rem;
  line-height: 1;
}
@media (pointer: coarse) {
  /* Full 44px boxes with no negative margin. Clawing the width back with
     negative margins made adjacent hit areas overlap by 24px, so a tap between
     minus and the field landed on whichever won the stacking order. */
  .step-btn,
  .step-input {
    width: 44px;
    height: 44px;
  }
}

.prompt-wrap {
  position: relative;
}

/* A placeholder is a hint, not content — it must never wrap the textarea onto
   a second row and leave the composer scrolled before anything is typed. */
.prompt-wrap :deep(textarea::placeholder) {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

@media (pointer: coarse) {
  /* The app's primary input should clear the touch floor on its own rather
     than relying on the surrounding composer rim to catch the tap. */
  .prompt-wrap :deep(textarea) { min-height: 44px; }
}

.slash-palette {
  border: 1px solid var(--ink-line);
  border-radius: var(--radius-sm);
  background: var(--ink-1);
  margin-bottom: 4px;
  overflow: hidden;
}

.slash-item--active {
  background: var(--ink-2);
}

.slash-item--active .slash-desc {
  color: var(--paper-2);
}

.beam-frame {
  position: relative;
}

/* When a recognised command is present, hide the textarea's own glyphs (keep
   the caret) so the mirror on top is the only visible text. Background is left
   untouched so the dark theme is preserved. */
.slash-hl :deep(textarea) {
  color: transparent;
  -webkit-text-fill-color: transparent;
  caret-color: var(--paper-0);
}

/* Text-highlight overlay: pixel-aligned with the textarea, painting the
   command token in the accent colour and the rest in the normal text colour.
   Colours are owned HERE, not copied off the textarea — its computed color is
   `transparent` while the highlight is active, so copying it made the args
   after the command invisible. */
.slash-mirror {
  color: var(--paper-0);
  z-index: 5;
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
  pointer-events: none;
  overflow: hidden;
  user-select: none;
}

.mirror-cmd {
  color: var(--accent);
  font-weight: 500;
}

.slash-item {
  display: flex;
  align-items: baseline;
  gap: 0.75rem;
  width: 100%;
  padding: 6px 12px;
  text-align: left;
  background: transparent;
  border: none;
  cursor: pointer;
  font-family: inherit;
}

.slash-item:hover {
  background: var(--ink-2);
}

.slash-name {
  font-family: var(--font-mono);
  font-size: 0.8rem;
  color: var(--accent);
  white-space: nowrap;
}

.slash-desc {
  font-size: 0.75rem;
  color: var(--paper-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
