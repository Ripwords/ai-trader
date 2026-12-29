import { and, eq, lt, sql } from 'drizzle-orm'
import { createError } from 'h3'
import { getDb } from '../../../db/client'
import { agentRuns, RUNNING_PER_SYMBOL_UQ } from '../../../db/schema'
import { getOwnerId } from '../../db/repo'
import { resolveSymbol } from '../../lib/yahoo'
import { AgentRunTee } from '../../utils/agents-tee'
import { symbolKey } from '../briefs/listing'
import { buildOwnerContext } from './owner-context'
import { splitNdjson } from '../../utils/ndjson'

export interface AgentsRunBody {
  symbol: string
  max_debate_rounds?: number
  max_risk_discuss_rounds?: number
  deep_thinking?: boolean
  reasoning_effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  response_language?: 'en-US' | 'zh-TW' | 'zh-CN' | 'ja-JP' | 'ko-KR' | 'de-DE'
  selected_analysts?: string[]
  trade_date?: string
  /** 'chat' from the chat's agents_debate tool; anything else is a research-page run. */
  origin?: string
}

type Transaction = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0]
type Reserve = (tx: Transaction, runId: string) => Promise<void>

/** The API runs one debate at a time and queues the rest. A brief has a deadline, so it starts only when nothing is ahead of it. */
async function requireIdle(tx: Transaction, userId: string, symbol: string) {
  const [active] = await tx.select({ id: agentRuns.id, userId: agentRuns.userId, symbol: agentRuns.symbol })
    .from(agentRuns).where(eq(agentRuns.status, 'running')).limit(1)
  if (active) throw alreadyRunning(active.userId === userId && symbolKey(active.symbol) === symbolKey(symbol) ? active.id : null)
}

export interface StartedRun {
  run: typeof agentRuns.$inferSelect
  userId: string
  upstream: Response
}

/**
 * Resolve + concurrency-gate + insert the agent_runs row + open the upstream
 * FastAPI NDJSON stream. Throws createError on every failure path
 * (400/409/422/502/503).
 */
export async function startAgentRun(body: AgentsRunBody, reserve?: Reserve): Promise<StartedRun> {
  const userId = await getOwnerId()
  if (!body?.symbol) throw createError({ statusCode: 400, statusMessage: 'symbol required' })

  const resolution = await resolveSymbol(body.symbol)
  if (resolution.status === 'error') {
    // The lookup itself failed, which says nothing about the symbol.
    throw createError({ statusCode: 503, statusMessage: 'symbol lookup failed, try again' })
  }
  if (resolution.status !== 'resolved') {
    throw createError({
      statusCode: 422,
      statusMessage: 'symbol could not be uniquely resolved — pick from search',
      data: resolution,
    })
  }
  const symbol = resolution.symbol
  const companyName = resolution.name
  const tradeDate = body.trade_date ?? new Date().toISOString().slice(0, 10)
  const db = getDb()

  if (reserve && symbolKey(symbol) !== symbolKey(body.symbol)) throw createError({ statusCode: 422, statusMessage: 'listing mismatch' })
  const inflight = await runningRunId(userId, symbol)
  if (inflight) throw alreadyRunning(inflight)
  const ownerContext = await buildOwnerContext(symbol, userId)
  const run = await db.transaction(async tx => {
    if (reserve) await requireIdle(tx, userId, symbol)
    const [inserted] = await tx.insert(agentRuns).values({
      userId, symbol, tradeDate, status: 'running',
      origin: reserve ? 'brief' : body.origin === 'chat' ? 'chat' : 'research',
      config: {
        company_name: companyName,
        max_debate_rounds: body.max_debate_rounds ?? 1,
        max_risk_discuss_rounds: body.max_risk_discuss_rounds ?? 1,
        deep_thinking: body.deep_thinking ?? true,
        reasoning_effort: body.reasoning_effort ?? 'medium',
        response_language: body.response_language ?? 'en-US',
        selected_analysts: body.selected_analysts ?? ['market', 'social', 'news', 'fundamentals'],
        // Kept so a resumed run decides for the same owner it started with.
        owner_context: ownerContext,
      },
    }).returning()
    if (!inserted) throw new Error('failed to insert run')
    await reserve?.(tx, inserted.id)
    return inserted
  }).catch(async (e: unknown) => {
    if (!isRunningPerSymbolViolation(e)) throw e
    throw alreadyRunning(await runningRunId(userId, symbol))
  })

  const apiBase = process.env.NUXT_API_BASE_URL ?? 'http://api:8000'
  const internalBearer = process.env.INTERNAL_BEARER ?? process.env.NUXT_INTERNAL_BEARER ?? ''
  const upstream = await fetch(`${apiBase}/agents/run`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${internalBearer}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      symbol,
      company_name: companyName,
      trade_date: tradeDate,
      max_debate_rounds: body.max_debate_rounds ?? 1,
      max_risk_discuss_rounds: body.max_risk_discuss_rounds ?? 1,
      deep_thinking: body.deep_thinking ?? true,
      reasoning_effort: body.reasoning_effort ?? 'medium',
      response_language: body.response_language ?? 'en-US',
      selected_analysts: body.selected_analysts ?? ['market', 'social', 'news', 'fundamentals'],
      run_id: run.id,
      owner_context: ownerContext,
    }),
  }).catch(() => null)

  if (!upstream?.ok || !upstream.body) {
    // finishedAt is what the active-runs poller keys "recently finished" on;
    // without it a failed start vanished from the UI instead of showing.
    await db.update(agentRuns)
      .set({
        status: 'failed',
        error: upstream ? `upstream ${upstream.status}` : 'agents service unreachable',
        finishedAt: new Date(),
      })
      .where(eq(agentRuns.id, run.id))
    throw createError({ statusCode: 502, statusMessage: 'upstream agents service failed' })
  }

  return { run, userId, upstream }
}

async function runningRunId(userId: string, symbol: string): Promise<string | null> {
  const rows = await getDb()
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(
      eq(agentRuns.userId, userId),
      eq(agentRuns.symbol, symbol),
      eq(agentRuns.status, 'running'),
    ))
    .limit(1)
  return rows[0]?.id ?? null
}

function alreadyRunning(runId: string | null) {
  return createError({
    statusCode: 409,
    statusMessage: runId ? 'a run is already in progress for this symbol' : 'another debate is in progress',
    data: { run_id: runId },
  })
}

/** Drizzle wraps the pg error, so check the error and its cause. */
export function isRunningPerSymbolViolation(e: unknown): boolean {
  for (let err: unknown = e; err instanceof Error; err = err.cause) {
    const pg = err as Error & { code?: string; constraint?: string }
    if (pg.code === '23505' && pg.constraint === RUNNING_PER_SYMBOL_UQ) return true
  }
  return false
}

// The api heartbeats every 15 s, but its whole process can stall for minutes on
// a host short of memory. Stays under fetch's own 300 s body timeout, which
// would end the run with a bare "terminated".
const UPSTREAM_IDLE_TIMEOUT_MS = 270_000

async function readWithin<T>(reader: ReadableStreamDefaultReader<T>, ms: number): Promise<ReadableStreamReadResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const idle = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no data from the agents service for ${Math.round(ms / 1000)}s`)), ms)
  })
  try {
    return await Promise.race([reader.read(), idle])
  }
  finally {
    clearTimeout(timer)
  }
}

/**
 * Consume the upstream NDJSON stream entirely into a fresh AgentRunTee. Callers
 * start it with ``void`` so it outlives the HTTP request; the app is a
 * long-lived Node process, and this reader keeps the api from seeing a client
 * disconnect. Every exit writes a terminal state: the tee writes it on
 * run-end, and any other ending records an error event first.
 */
export async function drainIntoTee(
  upstream: Response,
  runId: string,
  userId: string,
  opts: { idleTimeoutMs?: number; startSeq?: number } = {},
): Promise<void> {
  const idleTimeoutMs = opts.idleTimeoutMs ?? UPSTREAM_IDLE_TIMEOUT_MS
  const tee = new AgentRunTee(runId, userId, { startSeq: opts.startSeq })
  const reader = upstream.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let endReason = 'stream ended without terminal event'
  activeDrains.add(runId)
  try {
    while (true) {
      const { value, done } = await readWithin(reader, idleTimeoutMs)
      if (done) break
      const { events, rest } = splitNdjson(buf, decoder.decode(value, { stream: true }))
      buf = rest
      for (const ev of events) tee.push(ev)
    }
    for (const ev of splitNdjson(buf, '\n').events) tee.push(ev)
  } catch (e: unknown) {
    console.error('[agents-async] drain failed', (e as Error)?.message)
    endReason = e instanceof Error ? e.message : String(e)
    void reader.cancel().catch(() => {})
  } finally {
    await tee.end(endReason)
    activeDrains.delete(runId)
  }
}

const activeDrains = new Set<string>()

/** Whether this process is still writing the run's events. */
export function isDraining(runId: string): boolean {
  return activeDrains.has(runId)
}

/**
 * A drain lives in the web process, so a restart orphans every run that was
 * running before it. Runs started since boot have live drains in this process.
 */
export async function failInterruptedRuns(bootedAt: Date): Promise<void> {
  await getDb().update(agentRuns)
    .set({ status: 'failed', finishedAt: new Date(), error: 'interrupted by a web server restart' })
    .where(and(eq(agentRuns.status, 'running'), lt(agentRuns.startedAt, bootedAt)))
}
