import { and, asc, count, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import { getDb } from '../../../db/client'
import { agentDecisions, agentMessages, agentRuns, briefResearch, briefs } from '../../../db/schema'
import type { BriefKind, CallResearch } from '../../../types/briefs'
import { utcToZonedLocal } from '../../../types/zoned-time'
import { getOwnerId } from '../../db/repo'
import { drainIntoTee, startAgentRun } from '../agents/start-run'
import { finishBrief, recordCalls, type BriefTransaction } from './store'
import { filterDraft, planChecks } from './support'

const limits: Record<BriefKind, number> = { morning: 3, event: 1, market_open: 0, midday: 0, market_close: 0 }
const DAILY_LIMIT = 5

interface Request {
  briefId: string
  symbol: string
}

async function remaining(tx: BriefTransaction, timezone: string, now: Date) {
  const today = utcToZonedLocal(now, timezone).slice(0, 10)
  const [row] = await tx.select({ n: count() }).from(briefResearch).where(and(eq(briefResearch.started, true),
    sql`(${briefResearch.createdAt} at time zone ${timezone})::date = ${today}::date`))
  return DAILY_LIMIT - (row?.n ?? 0)
}

async function latestDecisions(tx: BriefTransaction, userId: string, symbols: string[]) {
  const latest = new Map<string, CallResearch>()
  if (!symbols.length) return latest
  // Keep the left join: a newer complete run without a decision still rules out every older one.
  const rows = await tx.selectDistinctOn([agentRuns.symbol], {
    symbol: agentRuns.symbol, runId: agentRuns.id, finishedAt: agentRuns.finishedAt, rating: agentDecisions.rating,
    ownerVerdict: sql<string | null>`(
      select m.payload->>'owner_verdict' from ${agentMessages} m
      where m.run_id = ${agentRuns.id} and m.kind = 'decision' order by m.seq desc limit 1
    )`,
  }).from(agentRuns)
    .leftJoin(agentDecisions, and(eq(agentDecisions.runId, agentRuns.id), eq(agentDecisions.userId, userId),
      eq(agentDecisions.symbol, agentRuns.symbol)))
    .where(and(eq(agentRuns.status, 'complete'), eq(agentRuns.userId, userId), inArray(agentRuns.symbol, symbols)))
    .orderBy(agentRuns.symbol, desc(agentRuns.finishedAt), desc(agentRuns.startedAt), desc(agentRuns.id))
  for (const { symbol, runId, rating, finishedAt, ownerVerdict } of rows) {
    if (finishedAt && rating) latest.set(symbol, { runId, rating, ownerVerdict, finishedAt: finishedAt.toISOString() })
  }
  return latest
}

function matching({ briefId, symbol }: Request) {
  return and(eq(briefResearch.briefId, briefId), eq(briefResearch.symbol, symbol))
}

async function reconcile(userId: string, timezone: string, now: Date) {
  return getDb().transaction(async tx => {
    const pending = await tx.select().from(briefs).where(eq(briefs.status, 'checking'))
      .orderBy(asc(briefs.publishBy), asc(briefs.id)).for('update')
    if (!pending.length) return
    const [active] = await tx.select({ id: agentRuns.id, symbol: agentRuns.symbol, userId: agentRuns.userId })
      .from(agentRuns).where(eq(agentRuns.status, 'running')).limit(1)
    const allowance = await remaining(tx, timezone, now)
    let request: Request | undefined
    for (const brief of pending) {
      const { draft, publishAt, publishBy, id: briefId } = brief
      if (!draft || !publishAt || !publishBy) continue
      const checks = await tx.select({
        symbol: briefResearch.symbol, runId: briefResearch.runId, started: briefResearch.started,
        error: briefResearch.error, status: agentRuns.status,
      }).from(briefResearch).leftJoin(agentRuns, eq(agentRuns.id, briefResearch.runId))
        .where(eq(briefResearch.briefId, briefId))
      const latest = await latestDecisions(tx, userId, checks.map(c => c.symbol))
      const places = Math.min(allowance, limits[brief.kind] - checks.filter(c => c.started).length)
      const plan = planChecks(draft.content, checks, latest, active?.userId === userId ? active : null, places, now, publishBy)
      for (const { symbol, runId, error } of plan.updates) {
        await tx.update(briefResearch).set({ runId, error }).where(matching({ briefId, symbol }))
      }
      if (!active && plan.next) request ??= { briefId, symbol: plan.next }
      if (plan.waiting || now < publishAt) continue
      const result = filterDraft(draft, plan.decisions)
      await finishBrief(brief, result, async tx => {
        await recordCalls(tx, briefId, result.calls, now)
      }, now, tx, timezone)
    }
    return request
  })
}

class ReservationLost extends Error {}

async function reserve(tx: BriefTransaction, request: Request, runId: string, timezone: string, now: Date) {
  // Admission already holds the global run lock. Recheck after the symbol and owner lookups.
  const [brief] = await tx.select({ kind: briefs.kind }).from(briefs)
    .where(and(eq(briefs.id, request.briefId), eq(briefs.status, 'checking'), gt(briefs.publishBy, now))).for('update')
  if (!brief || await remaining(tx, timezone, now) <= 0) throw new ReservationLost()
  const [used] = await tx.select({ n: count() }).from(briefResearch)
    .where(and(eq(briefResearch.briefId, request.briefId), eq(briefResearch.started, true)))
  if ((used?.n ?? 0) >= limits[brief.kind]) throw new ReservationLost()
  const rows = await tx.update(briefResearch).set({ runId, started: true, createdAt: now })
    .where(and(matching(request), eq(briefResearch.started, false), isNull(briefResearch.runId), isNull(briefResearch.error)))
    .returning({ symbol: briefResearch.symbol })
  if (!rows.length) throw new ReservationLost()
}

export async function checkBriefs(timezone: string, clock = () => new Date(), start = startAgentRun) {
  const userId = await getOwnerId()
  const request = await reconcile(userId, timezone, clock())
  if (!request) return
  try {
    const { upstream, run } = await start({ symbol: request.symbol },
      (tx, runId) => reserve(tx, request, runId, timezone, clock()))
    void drainIntoTee(upstream, run.id, userId).catch(err => console.error('[briefs:run] debate drain failed', err))
  } catch (err) {
    if (err instanceof ReservationLost) return
    const failure = err as { statusCode?: number, data?: { run_id?: string } }
    const shared = failure?.statusCode === 409
    const runId = shared ? failure.data?.run_id : null
    if (shared && !runId) return
    await getDb().update(briefResearch).set(runId ? { runId } : { error: 'The debate could not start.' })
      .where(and(matching(request), eq(briefResearch.started, false), isNull(briefResearch.runId), isNull(briefResearch.error)))
    if (!shared) await reconcile(userId, timezone, clock())
  }
}
