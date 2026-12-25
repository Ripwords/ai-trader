import type { H3Event } from 'h3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tool } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { z } from 'zod'
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'

const repo = vi.hoisted(() => ({
  appendMessages: vi.fn(async () => {}),
  createThread: vi.fn(async () => 'th-new'),
  getThread: vi.fn(async (_u: string, id: string) => (id === 'th-1' ? { id, title: 'Earnings chat' } : null)),
  keepThrough: vi.fn(async (_thread: string, _message: { id: string }): Promise<boolean> => false),
}))

/** The model's token stream, fed by the test. */
let feeder: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
const feed = { enqueue: (p: LanguageModelV3StreamPart) => feeder!.enqueue(p), close: () => feeder!.close() }
let lastModel: MockLanguageModelV3 | undefined
/** When set, the provider call itself fails, before any chunk. */
let providerFailure: Error | null = null
function makeModel() {
  return lastModel = new MockLanguageModelV3({
    doStream: async ({ abortSignal }) => {
      if (providerFailure) throw providerFailure
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start(c) {
          feeder = c
          c.enqueue({ type: 'stream-start', warnings: [] })
          c.enqueue({ type: 'text-start', id: 'x' })
          abortSignal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')))
        },
      })
      return { stream }
    },
  })
}
function finish(unified: 'stop' | 'length' = 'stop') {
  feed.enqueue({ type: 'text-end', id: 'x' })
  feed.enqueue({
    type: 'finish',
    finishReason: { unified, raw: unified },
    usage: {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 2, text: 2, reasoning: 0 },
    },
  })
  feed.close()
}

vi.mock('../../server/db/repo', () => ({
  getOwnerId: async () => 'user-1',
  titleFromText: (t: string) => t,
  ...repo,
}))
const deps = vi.hoisted(() => ({
  guideAccess: null as string | null,
  listWatchlist: async (): Promise<unknown[]> => [],
  warmGhostfolio: async (): Promise<void> => {},
  getGhostfolioTools: async (): Promise<Record<string, unknown>> => ({}),
  getGhostfolioStatus: async (): Promise<string> => 'ok',
  buildSystemPrompt: (status: string, _recall: string, _parts?: { memories?: readonly string[] }) => `sys:${status}`,
  makeTools: (): Record<string, unknown> => ({}),
  listMemories: async (_owner: string): Promise<Array<{ content: string }>> => [],
}))
const rememberFromTurn = vi.hoisted(() => vi.fn(async (_turn: { ownerId: string; userText: string; priorAssistantText: string }) => {}))
vi.mock('../../server/lib/agents', () => ({
  getJobAssignments: async () => deps.guideAccess ? { chat: 'a1' } : null,
  getAgent: async () => deps.guideAccess ? { toolAccess: deps.guideAccess } : null,
}))
vi.mock('../../server/lib/chat-memory', () => ({ listMemories: (owner: string) => deps.listMemories(owner) }))
vi.mock('../../server/lib/chat-memory-extract', () => ({ rememberFromTurn }))
vi.mock('../../server/llm/http', () => ({ getApiClient: () => ({ listWatchlist: () => deps.listWatchlist() }) }))
vi.mock('../../server/llm/mcp', () => ({
  warmGhostfolio: () => deps.warmGhostfolio(),
  getGhostfolioTools: () => deps.getGhostfolioTools(),
  getGhostfolioStatus: () => deps.getGhostfolioStatus(),
}))
vi.mock('../../server/llm/chat-context', () => ({
  buildSystemPrompt: (s: string, r: string, parts?: { memories?: readonly string[] }) => deps.buildSystemPrompt(s, r, parts),
}))
vi.mock('../../server/llm/tools', () => ({ makeTools: () => deps.makeTools() }))
vi.mock('../../server/lib/prompts/chat-runtime', () => ({ loadChatPromptInputs: async () => ({}) }))
vi.mock('../../server/llm/recall', () => ({ buildRecallContext: async () => '' }))
const nameThread = vi.fn(async (_id: string, _q: string, _t: string) => {})
vi.mock('../../server/lib/chat-title', () => ({ nameThread }))
vi.mock('../../server/lib/llm-cost', () => ({ recordUsageSafely: vi.fn(async () => {}) }))
vi.mock('../../server/llm/model', () => ({
  resolveAgent: async () => ({
    model: makeModel(),
    spec: 'mock/model',
    providerKind: 'openai',
    modelId: 'model',
    agent: { id: 'a1', name: 'Mock', toolAccess: 'full' },
    backup: { used: false, reason: null },
    answered: () => ({ agent: { name: 'Mock' }, spec: 'mock/model', billing: 'api' }),
    release: async () => {},
  }),
  supportsForcedToolChoice: () => false,
}))
const notify = vi.hoisted(() => ({
  enqueueNotificationSafely: vi.fn(async (_m: { kind: string; dedupeKey: string; subject: string; bodyText: string; url: string | null }) => {}),
}))
vi.mock('../../server/lib/notifications', () => ({ ...notify, appPublicUrl: () => null }))
vi.mock('h3', async (orig) => {
  const actual = await orig<typeof import('h3')>()
  return {
    ...actual,
    readBody: (e: { _body: unknown }) => Promise.resolve(e._body),
    getRouterParam: (e: { _params: Record<string, string> }, k: string) => e._params[k],
  }
})

const { chatStreams } = await import('../../server/lib/chat-streams')
const { chatPresence } = await import('../../server/lib/chat-presence')
const post = (await import('../../server/api/chat.post')).default as (e: H3Event) => Promise<Response>
const resume = (await import('../../server/api/chat/[id]/stream.get')).default as (e: H3Event) => Promise<Response | null>
const stop = (await import('../../server/api/chat/[id]/stop.post')).default as (e: H3Event) => Promise<unknown>
const stopSend = (await import('../../server/api/chat/stop.post')).default as (e: H3Event) => Promise<unknown>

const event = (body: unknown, params: Record<string, string> = {}) =>
  ({ _body: body, _params: params, context: {}, node: { req: {}, res: {} } }) as unknown as H3Event

const userMessage = (text: string) => ({ id: 'u1', role: 'user', parts: [{ type: 'text', text }] })

async function until(pred: () => boolean) {
  for (let i = 0; i < 200 && !pred(); i++) await new Promise(r => setTimeout(r, 5))
  if (!pred()) throw new Error('condition never held')
}

function assistantSaves() {
  return (repo.appendMessages.mock.calls as unknown as Array<[string, Array<{ role: string; parts: unknown[]; metadata?: unknown }>]>)
    .flatMap(([thread, msgs]) => msgs.filter(m => m.role === 'assistant').map(m => ({ thread, ...m })))
}

beforeEach(() => {
  notify.enqueueNotificationSafely.mockClear()
  repo.appendMessages.mockClear()
  repo.createThread.mockClear()
  feeder = undefined
})

afterEach(async () => {
  const left = chatStreams.stop('th-1')
  if (left) await left.done
})

describe('POST /api/chat', () => {
  it('names the thread in the headers and streams the reply as SSE', async () => {
    const res = await post(event({ messages: [userMessage('hi')] }))
    expect(res.headers.get('X-Chat-Id')).toBe('th-new')
    expect(res.headers.get('x-vercel-ai-ui-message-stream')).toBe('v1')

    await until(() => chatStreams.isActive('th-new') && feeder !== undefined)
    feed.enqueue({ type: 'text-delta', id: 'x', delta: 'Hello' })
    finish()

    const body = await res.text()
    expect(body).toContain('"delta":"Hello"')
    expect(body.trimEnd().endsWith('data: [DONE]')).toBe(true)
    expect(assistantSaves()).toHaveLength(1)
    expect(nameThread).toHaveBeenCalledWith('th-new', 'hi', 'hi')
  })

  it('names only a thread it just created', async () => {
    nameThread.mockClear()
    const res = await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => chatStreams.isActive('th-1') && feeder !== undefined)
    finish()
    await res.text()
    expect(nameThread).not.toHaveBeenCalled()
  })

  it('saves a reply that ended on an error with the error on it', async () => {
    const res = await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => feeder !== undefined)
    feed.enqueue({ type: 'text-delta', id: 'x', delta: 'half' })
    feed.enqueue({ type: 'error', error: new Error('context window exceeded') })
    feed.close()

    expect(await res.text()).toContain('The assistant stopped early: context window exceeded')
    const [saved] = assistantSaves()
    expect(saved?.metadata).toMatchObject({ error: 'The assistant stopped early: context window exceeded' })
  })

  it('marks a reply that ended with no answer, live and when saved', async () => {
    const res = await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => feeder !== undefined)
    finish()

    expect(await res.text()).toContain('"messageMetadata":{"error":"The model returned no answer."')
    const [saved] = assistantSaves()
    expect(saved?.metadata).toMatchObject({ error: 'The model returned no answer.' })
  })

  it('marks a reply cut off at the output limit', async () => {
    await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => feeder !== undefined)
    feed.enqueue({ type: 'text-delta', id: 'x', delta: 'half an ans' })
    finish('length')
    await until(() => !chatStreams.isActive('th-1'))

    const [saved] = assistantSaves()
    expect(saved?.metadata).toMatchObject({ error: expect.stringMatching(/output limit/) })
  })

  it('saves a reply that failed before its first chunk, carrying the error', async () => {
    providerFailure = new Error('401 invalid api key')
    try {
      const res = await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
      expect(await res.text()).toContain('The assistant stopped early: 401 invalid api key')
      await until(() => !chatStreams.isActive('th-1'))

      const [saved] = assistantSaves()
      expect(saved?.thread).toBe('th-1')
      expect(saved?.metadata).toMatchObject({ error: 'The assistant stopped early: 401 invalid api key' })
    } finally {
      providerFailure = null
    }
  })

  it('keeps generating and saves the reply after the client disconnects', async () => {
    const res = await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => chatStreams.isActive('th-1') && feeder !== undefined)
    await res.body!.cancel()

    feed.enqueue({ type: 'text-delta', id: 'x', delta: 'still here' })
    finish()

    await until(() => !chatStreams.isActive('th-1'))
    const [saved] = assistantSaves()
    expect(saved?.thread).toBe('th-1')
    expect(JSON.stringify(saved?.parts)).toContain('still here')
  })

  it('refuses a second message while the thread is still replying', async () => {
    await post(event({ messages: [userMessage('one')], chatId: 'th-1' }))
    await until(() => chatStreams.isActive('th-1') && feeder !== undefined)

    await expect(post(event({ messages: [userMessage('two')], chatId: 'th-1' }))).rejects.toMatchObject({ statusCode: 409, data: { code: 'chat_busy' } })
    expect(repo.appendMessages).toHaveBeenCalledTimes(1)

    finish()
    await until(() => !chatStreams.isActive('th-1'))
  })
})

describe('POST /api/chat usage', () => {
  it('records the tokens of the steps that finished when a later step fails', async () => {
    const { recordUsageSafely } = await import('../../server/lib/llm-cost')
    vi.mocked(recordUsageSafely).mockClear()
    deps.makeTools = () => ({ echo: tool({ inputSchema: z.object({}), execute: async () => 'ok' }) })
    try {
      const res = await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
      await until(() => feeder !== undefined)
      const first = feeder
      feed.enqueue({ type: 'text-end', id: 'x' })
      feed.enqueue({ type: 'tool-call', toolCallId: 'c1', toolName: 'echo', input: '{}' })
      feed.enqueue({
        type: 'finish',
        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
        usage: {
          inputTokens: { total: 900, noCache: 200, cacheRead: 700, cacheWrite: 0 },
          outputTokens: { total: 40, text: 40, reasoning: 0 },
        },
      })
      providerFailure = new Error('rate limited')
      feed.close()
      expect(first).toBeDefined()
      await res.text()
      await until(() => vi.mocked(recordUsageSafely).mock.calls.length > 0)
      expect(vi.mocked(recordUsageSafely).mock.calls[0]?.[0]).toMatchObject({ inputTokens: 900, outputTokens: 40, cachedInputTokens: 700, startedAt: expect.any(Date) })
    } finally {
      providerFailure = null
      deps.makeTools = () => ({})
    }
  })
})

describe('POST /api/chat /tools', () => {
  it('filters the guide to agent access and discovered views without resolving a model', async () => {
    lastModel = undefined
    deps.guideAccess = 'read'
    deps.makeTools = () => ({ research_get: {}, trade_place_order: {} })
    try {
      const res = await post(event({ messages: [userMessage('/tools')], chatId: 'th-1' }))
      const body = await res.text()
      expect(body).toContain('research_get')
      expect(body).not.toContain('trade_place_order')
      expect(body).not.toContain('ghostfolio_read')
      expect(lastModel).toBeUndefined()
    } finally {
      deps.guideAccess = null
      deps.makeTools = () => ({})
    }
  })

  it('explains unavailable commands without asking the model to use them', async () => {
    const res = await post(event({ messages: [userMessage('/thesis-tracker NVDA')], chatId: 'th-1' }))
    const body = await res.text()
    expect(body).toMatch(/agent.*access/i)
    expect(lastModel?.doStreamCalls).toHaveLength(0)
  })

  it('answers with the tool guide without resolving or calling a model', async () => {
    lastModel = undefined
    const res = await post(event({ messages: [userMessage('/tools')], chatId: 'th-1' }))
    const body = await res.text()
    await until(() => !chatStreams.isActive('th-1'))

    expect(lastModel).toBeUndefined()
    expect(body).toContain('"type":"data-tool-guide"')
    expect(body).toContain('"type":"finish"')
    expect(body).toContain('"finishReason":"stop"')
    expect(body.trimEnd().endsWith('data: [DONE]')).toBe(true)

    const [saved] = assistantSaves()
    expect(assistantSaves()).toHaveLength(1)
    const types = (saved!.parts as Array<{ type: string }>).map(p => p.type)
    expect(types).toContain('data-tool-guide')
    expect(types).toContain('text')
    const guide = (saved!.parts as Array<{ type: string; data?: { categories: unknown[]; commands: unknown[] } }>)
      .find(p => p.type === 'data-tool-guide')!.data!
    expect(body).toMatch(/app.*capabilities/i)
    expect(body).not.toContain('ghostfolio_read')
    expect(guide.categories.length).toBeGreaterThan(0)
    expect(guide.commands.length).toBeGreaterThan(0)
  })
})

describe('POST /api/chat concurrent sends', () => {
  it('refuses the second of two near-simultaneous sends before saving its question', async () => {
    let release!: () => void
    repo.keepThrough.mockImplementationOnce(() => new Promise(r => { release = () => r(false) }))
    const first = post(event({ messages: [userMessage('one')], chatId: 'th-1' }))
    const second = post(event({ messages: [{ ...userMessage('two'), id: 'u2' }], chatId: 'th-1' }))

    await expect(second).rejects.toMatchObject({ statusCode: 409, data: { code: 'chat_busy' } })
    await until(() => release !== undefined)
    release()
    await first
    await until(() => feeder !== undefined)
    finish()
    await until(() => !chatStreams.isActive('th-1'))

    const questions = (repo.appendMessages.mock.calls as unknown as Array<[string, Array<{ id: string; role: string }>]>)
      .flatMap(([, msgs]) => msgs.filter(m => m.role === 'user').map(m => m.id))
    expect(questions).toEqual(['u1'])
  })
})

describe('POST /api/chat retry', () => {
  it('does not save the question again when retrying its reply', async () => {
    repo.keepThrough.mockClear()
    repo.keepThrough.mockResolvedValueOnce(true)
    await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => feeder !== undefined)
    finish()
    await until(() => !chatStreams.isActive('th-1'))

    const roles = (repo.appendMessages.mock.calls as unknown as Array<[string, Array<{ role: string }>]>)
      .flatMap(([, msgs]) => msgs.map(m => m.role))
    expect(roles).toEqual(['assistant'])
    // The saved question is the cut point: the failed reply after it goes.
    expect(repo.keepThrough).toHaveBeenCalledWith('th-1', expect.objectContaining({ id: 'u1', role: 'user' }))
  })
})

describe('POST /api/chat pre-flight', () => {
  afterEach(() => {
    vi.useRealTimers()
    deps.listWatchlist = async () => []
    deps.warmGhostfolio = async () => {}
    deps.getGhostfolioTools = async () => ({})
    deps.getGhostfolioStatus = async () => 'ok'
  })

  it('does not count loading the MCP client against the connection deadline', async () => {
    vi.useFakeTimers()
    const after = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })
    let warm = false
    deps.warmGhostfolio = () => after(2_000).then(() => { warm = true })
    deps.getGhostfolioStatus = () => after(warm ? 2_000 : 4_000).then(() => 'ok')
    const prompts: string[] = []
    const realPrompt = deps.buildSystemPrompt
    deps.buildSystemPrompt = (status, recall) => {
      prompts.push(status)
      return realPrompt(status, recall)
    }

    const res = await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    const reader = res.body!.getReader()
    await reader.read()
    await vi.advanceTimersByTimeAsync(4_100)
    expect(prompts).toEqual(['ok'])

    deps.buildSystemPrompt = realPrompt
    finish()
    await reader.cancel()
  })

  it('sends the first bytes at once and starts without a hung MCP or watchlist', async () => {
    vi.useFakeTimers()
    const hang = () => new Promise<never>(() => {})
    deps.getGhostfolioTools = hang
    deps.getGhostfolioStatus = hang
    deps.listWatchlist = hang
    const prompts: string[] = []
    const realPrompt = deps.buildSystemPrompt
    deps.buildSystemPrompt = (status, recall) => {
      prompts.push(status)
      return realPrompt(status, recall)
    }

    const res = await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe(': connected\n\n')

    await vi.advanceTimersByTimeAsync(2_900)
    expect(feeder).toBeUndefined()
    await vi.advanceTimersByTimeAsync(200)
    expect(feeder).toBeDefined()
    expect(prompts).toEqual(['failing'])

    deps.buildSystemPrompt = realPrompt
    finish()
    await reader.cancel()
  })
})

describe('GET /api/chat/:id/stream', () => {
  it('answers 204 when no reply is in progress', async () => {
    const res = await resume(event(undefined, { id: 'th-1' }))
    expect(res).toBeInstanceOf(Response)
    expect(res!.status).toBe(204)
  })

  it('replays the reply so far and follows it to the end', async () => {
    await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => chatStreams.isActive('th-1') && feeder !== undefined)
    feed.enqueue({ type: 'text-delta', id: 'x', delta: 'early ' })
    await new Promise(r => setTimeout(r, 10))

    const res = await resume(event(undefined, { id: 'th-1' }))
    feed.enqueue({ type: 'text-delta', id: 'x', delta: 'late' })
    finish()

    const body = await res!.text()
    expect(body).toContain('"delta":"early "')
    expect(body).toContain('"delta":"late"')
    expect(body).toContain('"type":"finish"')
  })
})

describe('chat reply notification', () => {
  const queued = () => notify.enqueueNotificationSafely.mock.calls.map(c => c[0])

  it('pushes a finished reply when nobody is looking at the chat', async () => {
    await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => feeder !== undefined)
    feed.enqueue({ type: 'text-delta', id: 'x', delta: '**Hello** there' })
    finish()
    await until(() => notify.enqueueNotificationSafely.mock.calls.length > 0)

    const [saved] = assistantSaves() as Array<{ id?: string }>
    expect(queued()).toHaveLength(1)
    expect(queued()[0]).toMatchObject({
      kind: 'chat_reply',
      dedupeKey: `chat:${saved!.id}`,
      subject: 'Earnings chat',
      url: '/?c=th-1',
      bodyText: 'Hello there',
    })
  })

  it('stays quiet while a client is looking at the chat', async () => {
    chatPresence.report('tab-test', { threadId: 'th-1', away: false }, new Date())
    try {
      await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
      await until(() => feeder !== undefined)
      feed.enqueue({ type: 'text-delta', id: 'x', delta: 'Hello' })
      finish()
      await until(() => !chatStreams.isActive('th-1'))
      await new Promise(r => setTimeout(r, 20))
      expect(assistantSaves()).toHaveLength(1)
      expect(queued()).toEqual([])
    }
    finally {
      chatPresence.report('tab-test', { threadId: 'th-1', away: true }, new Date())
    }
  })

  it('says the reply failed', async () => {
    await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => feeder !== undefined)
    feed.enqueue({ type: 'error', error: new Error('context window exceeded') })
    feed.close()
    await until(() => notify.enqueueNotificationSafely.mock.calls.length > 0)

    expect(queued()[0]?.bodyText).toBe('Reply failed. The assistant stopped early: context window exceeded')
  })

  it('does not push a reply the user stopped', async () => {
    await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => chatStreams.isActive('th-1') && feeder !== undefined)
    feed.enqueue({ type: 'text-delta', id: 'x', delta: 'partial' })
    await new Promise(r => setTimeout(r, 10))
    await stop(event(undefined, { id: 'th-1' }))
    await until(() => !chatStreams.isActive('th-1'))
    await new Promise(r => setTimeout(r, 20))

    expect(assistantSaves()).toHaveLength(1)
    expect(queued()).toEqual([])
  })
})

describe('POST /api/chat shared memory', () => {
  const USD = 'The owner holds mostly USD assets against a MYR base; this is intentional.'
  const realPrompt = deps.buildSystemPrompt

  beforeEach(() => {
    rememberFromTurn.mockReset().mockResolvedValue(undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    deps.listMemories = async () => []
    deps.buildSystemPrompt = realPrompt
  })

  it('gives every turn the saved memories in its system prompt', async () => {
    deps.listMemories = async () => [{ content: USD }]
    const seen: Array<readonly string[] | undefined> = []
    deps.buildSystemPrompt = (status, recall, parts) => {
      seen.push(parts?.memories)
      return realPrompt(status, recall)
    }
    const res = await post(event({ messages: [userMessage('should I buy more NVDA?')], chatId: 'th-1' }))
    await until(() => feeder !== undefined)
    finish()
    await res.text()
    expect(seen).toEqual([[USD]])
  })

  it('starts the reply without memories when the store is down or slow', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    deps.listMemories = async () => { throw new Error('db down') }
    const res = await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => feeder !== undefined)
    finish()
    await res.text()
    await until(() => !chatStreams.isActive('th-1'))
    err.mockRestore()

    vi.useFakeTimers()
    deps.listMemories = () => new Promise<never>(() => {})
    feeder = undefined
    const slow = await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await vi.advanceTimersByTimeAsync(2_100)
    expect(feeder).toBeDefined()
    finish()
    await slow.body!.cancel()
  })

  it('extracts from the owner\'s message once the reply is saved, with the previous reply as context', async () => {
    const history = [
      { id: 'u0', role: 'user', parts: [{ type: 'text', text: 'how is my book?' }] },
      { id: 'a0', role: 'assistant', parts: [{ type: 'text', text: 'It is 80% tech. Is that intended?' }] },
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'yes, on purpose' }] },
    ]
    const res = await post(event({ messages: history, chatId: 'th-1' }))
    await until(() => feeder !== undefined)
    feed.enqueue({ type: 'text-delta', id: 'x', delta: 'Noted.' })
    expect(rememberFromTurn).not.toHaveBeenCalled()
    finish()
    await res.text()
    await until(() => rememberFromTurn.mock.calls.length > 0)

    expect(rememberFromTurn).toHaveBeenCalledExactlyOnceWith({
      ownerId: 'user-1',
      userText: 'yes, on purpose',
      priorAssistantText: 'It is 80% tech. Is that intended?',
    })
    expect(assistantSaves()).toHaveLength(1)
  })

  it('does not hold the reply open while extraction runs', async () => {
    rememberFromTurn.mockReturnValue(new Promise<never>(() => {}))
    const res = await post(event({ messages: [userMessage('usd is on purpose')], chatId: 'th-1' }))
    await until(() => feeder !== undefined)
    finish()
    expect((await res.text()).trimEnd().endsWith('data: [DONE]')).toBe(true)
    await until(() => !chatStreams.isActive('th-1'))
    expect(rememberFromTurn).toHaveBeenCalledOnce()
  })

  it('does not extract from a reply the owner stopped, or from /tools', async () => {
    await post(event({ messages: [userMessage('usd is on purpose')], chatId: 'th-1' }))
    await until(() => chatStreams.isActive('th-1') && feeder !== undefined)
    expect(await stop(event(undefined, { id: 'th-1' }))).toEqual({ stopped: true })
    await until(() => !chatStreams.isActive('th-1'))

    const res = await post(event({ messages: [userMessage('/tools')], chatId: 'th-1' }))
    await res.text()
    await until(() => !chatStreams.isActive('th-1'))
    expect(rememberFromTurn).not.toHaveBeenCalled()
  })
})

describe('POST /api/chat/:id/stop', () => {
  it('aborts the generation and saves the partial reply marked stopped', async () => {
    await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => chatStreams.isActive('th-1') && feeder !== undefined)
    feed.enqueue({ type: 'text-delta', id: 'x', delta: 'partial' })
    await new Promise(r => setTimeout(r, 10))

    expect(await stop(event(undefined, { id: 'th-1' }))).toEqual({ stopped: true })
    await until(() => !chatStreams.isActive('th-1'))

    const [saved] = assistantSaves()
    expect(JSON.stringify(saved?.parts)).toContain('partial')
    expect(saved?.metadata).toMatchObject({ stopped: true })
  })

  it('stops a reply stuck in a tool call and saves the call as ended', async () => {
    deps.makeTools = () => ({
      slow: tool({ inputSchema: z.object({}), execute: () => new Promise<never>(() => {}) }),
    })
    try {
      await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
      await until(() => feeder !== undefined)
      feed.enqueue({ type: 'text-end', id: 'x' })
      feed.enqueue({ type: 'tool-call', toolCallId: 'c1', toolName: 'slow', input: '{}' })
      feed.enqueue({
        type: 'finish',
        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      })
      feed.close()
      await new Promise(r => setTimeout(r, 20))

      expect(await stop(event(undefined, { id: 'th-1' }))).toEqual({ stopped: true })
      expect(chatStreams.isActive('th-1')).toBe(false)

      const [saved] = assistantSaves()
      expect(saved?.metadata).toMatchObject({ stopped: true })
      const call = saved?.parts.find(p => (p as { type: string }).type === 'tool-slow') as { state: string } | undefined
      expect(call?.state).toBe('output-error')
    } finally {
      deps.makeTools = () => ({})
    }
  })

  it('passes saved static and dynamic calls through as history without running them again', async () => {
    const names = ['search_news', 'search_web', 'thesis_tracker', 'research_get', 'dyp_ask', 'investment_research', 'ghostfolio_get_orders']
    const parts = names.flatMap(toolName => ['dynamic-tool', `tool-${toolName}`].map(type => ({
      type, toolName, toolCallId: `${type}-${toolName}`, input: {}, state: 'output-available', output: { results: [] },
    })))
    const execute = vi.fn()
    deps.makeTools = () => ({ search_web: tool({ inputSchema: z.object({}), execute }) })
    try {
      const reply = { id: 'a', role: 'assistant', parts }
      await post(event({ messages: [userMessage('hi'), reply, userMessage('again')], chatId: 'th-1' }))
      await until(() => feeder !== undefined)
      finish()
      await until(() => !chatStreams.isActive('th-1'))
      const prompt = JSON.stringify(lastModel!.doStreamCalls[0]!.prompt)
      for (const part of parts) expect(prompt).toContain(part.toolCallId)
      expect(execute).not.toHaveBeenCalled()
    } finally {
      deps.makeTools = () => ({})
    }
  })

  it('leaves out tool calls that never finished when sending the history on', async () => {
    const stoppedReply = {
      id: 'a1',
      role: 'assistant',
      parts: [{ type: 'tool-slow', toolCallId: 'c1', state: 'input-available', input: {} }],
    }
    await post(event({ messages: [userMessage('hi'), stoppedReply, userMessage('again')], chatId: 'th-1' }))
    await until(() => feeder !== undefined)
    finish()
    await until(() => !chatStreams.isActive('th-1'))

    const prompt = JSON.stringify(lastModel!.doStreamCalls[0]!.prompt)
    expect(prompt).not.toContain('tool-call')
  })

  it('clears its settle timer once the stopped reply is saved', async () => {
    await post(event({ messages: [userMessage('hi')], chatId: 'th-1' }))
    await until(() => chatStreams.isActive('th-1') && feeder !== undefined)
    const set = vi.spyOn(globalThis, 'setTimeout')
    const clear = vi.spyOn(globalThis, 'clearTimeout')
    try {
      expect(await stop(event(undefined, { id: 'th-1' }))).toEqual({ stopped: true })
      const settle = set.mock.calls.findIndex(([, ms]) => ms === 5_000)
      expect(settle).toBeGreaterThanOrEqual(0)
      expect(clear).toHaveBeenCalledWith(set.mock.results[settle]!.value)
    } finally {
      set.mockRestore()
      clear.mockRestore()
    }
  })

  it('reports nothing to stop when idle', async () => {
    expect(await stop(event(undefined, { id: 'th-1' }))).toEqual({ stopped: false })
  })
})

describe('POST /api/chat/stop', () => {
  it('stops a send that has not reached the model yet, and names its new thread', async () => {
    const stopping = stopSend(event({ requestId: 'req-1' }))
    await post(event({ messages: [userMessage('hi')], requestId: 'req-1' }))

    expect(await stopping).toEqual({ stopped: true, threadId: 'th-new' })
    expect(chatStreams.isActive('th-new')).toBe(false)
    expect(feeder).toBeUndefined()
    const [saved] = assistantSaves()
    expect(saved).toMatchObject({ thread: 'th-new', metadata: { stopped: true } })
    const questions = (repo.appendMessages.mock.calls as unknown as Array<[string, Array<{ role: string }>]>)
      .flatMap(([, msgs]) => msgs.filter(m => m.role === 'user'))
    expect(questions).toHaveLength(1)
  })

  it('stops a send that is already generating', async () => {
    await post(event({ messages: [userMessage('hi')], chatId: 'th-1', requestId: 'req-2' }))
    await until(() => chatStreams.isActive('th-1') && feeder !== undefined)

    expect(await stopSend(event({ requestId: 'req-2' }))).toEqual({ stopped: true, threadId: 'th-1' })
    expect(chatStreams.isActive('th-1')).toBe(false)
  })

  it('rejects a missing request id', async () => {
    await expect(stopSend(event({}))).rejects.toMatchObject({ statusCode: 400 })
  })

  it('gives up on a send that never arrives', async () => {
    vi.useFakeTimers()
    try {
      const stopping = stopSend(event({ requestId: 'req-lost' }))
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await stopping).toEqual({ stopped: false })
    } finally {
      vi.useRealTimers()
    }
  })
})
