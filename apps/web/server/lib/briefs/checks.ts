import { and, asc, desc, eq, gt, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { getDb } from '../../../db/client'
import { agentDecisions, agentMessages, agentRuns, appSettings, briefResearch, briefs } from '../../../db/schema'
import type { BriefDraft, BriefKind, CallResearch } from '../../../types/briefs'
import { utcToZonedLocal } from '../../../types/zoned-time'
import { getOwnerId } from '../../db/repo'
import { AGENT_JOBS_KEY } from '../agents'
import { drainIntoTee, startAgentRun } from '../agents/start-run'
import { symbolKey } from './listing'
import { EXPIRY_MINUTES } from './slots'
import { finishBrief, recordCalls, type BriefTransaction } from './store'
import { countsAgainstLimit, filterDraft, planChecks } from './support'

const limits: Record<BriefKind, number> = { morning: 3, event: 1, market_open: 0, midday: 0, market_close: 0 }
const DAILY_LIMIT = 5
const PUBLISH_GRACE_MS = 15 * 60_000

interface Request {
  briefId: string
  symbol: string
}

const runOutcome = { started: briefResearch.started, status: agentRuns.status, runError: agentRuns.error }

async function usedPlaces(tx: BriefTransaction, where: SQL) {
  const rows = await tx.select(runOutcome).from(briefResearch).leftJoin(agentRuns, eq(agentRuns.id, briefResearch.runId))
    .where(and(eq(briefResearch.started, true), where))
  return rows.filter(countsAgainstLimit).length
}

async function remaining(tx: BriefTransaction, timezone: string, now: Date) {
  const today = utcToZonedLocal(now, timezone).slice(0, 10)
  return DAILY_LIMIT - await usedPlaces(tx, sql`(${briefResearch.createdAt} at time zone ${timezone})::date = ${today}::date`)
}

// Rank the latest run under each stored spelling before looking for a decision.
// A newer complete run without a decision rules out every older one.
export async function latestRunIds(db: BriefTransaction | ReturnType<typeof getDb>, userId: string) {
  const runs = db.selectDistinctOn([agentRuns.symbol], {
    symbol: agentRuns.symbol, id: agentRuns.id, finishedAt: agentRuns.finishedAt, startedAt: agentRuns.startedAt,
  }).from(agentRuns).where(and(eq(agentRuns.status, 'complete'), eq(agentRuns.userId, userId)))
    .orderBy(agentRuns.symbol, desc(agentRuns.finishedAt), desc(agentRuns.startedAt), desc(agentRuns.id)).as('runs')
  const rows = await db.select().from(runs).orderBy(desc(runs.finishedAt), desc(runs.startedAt), desc(runs.id))
  const ids = new Map<string, string>()
  for (const row of rows) {
    const key = symbolKey(row.symbol)
    if (!ids.has(key)) ids.set(key, row.id)
  }
  return ids
}

async function latestDecisions(tx: BriefTransaction, userId: string, symbols: string[]) {
  const latest = new Map<string, CallResearch>()
  if (!symbols.length) return latest
  const ids = await latestRunIds(tx, userId)
  const requested = symbols.flatMap(s => ids.get(symbolKey(s)) ?? [])
  if (!requested.length) return latest
  const rows = await tx.select({
    runId: agentRuns.id, finishedAt: agentRuns.finishedAt, rating: agentDecisions.rating,
    ownerVerdict: sql<string | null>`(
      select m.payload->>'owner_verdict' from ${agentMessages} m
      where m.run_id = ${agentRuns.id} and m.kind = 'decision' order by m.seq desc limit 1
    )`,
  }).from(agentRuns)
    .innerJoin(agentDecisions, and(eq(agentDecisions.runId, agentRuns.id), eq(agentDecisions.userId, userId),
      eq(agentDecisions.symbol, agentRuns.symbol)))
    .where(inArray(agentRuns.id, requested))
  const byId = new Map(rows.map(row => [row.runId, row]))
  for (const symbol of symbols) {
    const runId = ids.get(symbolKey(symbol))
    const row = runId && byId.get(runId)
    if (row && row.finishedAt && row.rating) latest.set(symbol, {
      runId: row.runId, rating: row.rating, ownerVerdict: row.ownerVerdict, finishedAt: row.finishedAt.toISOString(),
    })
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
    const [jobs] = await tx.select({
      updatedAt: appSettings.updatedAt,
      deep: sql<string | null>`${appSettings.value}->>'debate_deep'`,
      fast: sql<string | null>`${appSettings.value}->>'debate_fast'`,
    }).from(appSettings).where(eq(appSettings.key, AGENT_JOBS_KEY))
    const allowance = await remaining(tx, timezone, now)
    let request: Request | undefined
    for (const brief of pending) {
      const { draft, publishAt, publishBy, id: briefId } = brief
      const minutes = brief.kind === 'event' ? 60 : EXPIRY_MINUTES[brief.kind]
      // One written late can have a deadline past its slot's expiry, and publishes at the check after that.
      if (+now >= Math.max(+brief.dueAt + minutes * 60_000, +(publishBy ?? 0) + PUBLISH_GRACE_MS)) {
        await tx.update(briefs).set({ status: 'skipped', draft: null, finishedAt: now }).where(eq(briefs.id, briefId))
        continue
      }
      if (!draft || !publishAt || !publishBy) continue
      const rows = await tx.select({
        ...runOutcome, symbol: briefResearch.symbol, runId: briefResearch.runId, error: briefResearch.error,
        startedAt: agentRuns.startedAt, finishedAt: agentRuns.finishedAt,
        deep: sql<string | null>`${agentRuns.agents}->>'deep'`, fast: sql<string | null>`${agentRuns.agents}->>'fast'`,
      }).from(briefResearch).leftJoin(agentRuns, eq(agentRuns.id, briefResearch.runId))
        .where(eq(briefResearch.briefId, briefId))
      const pendingDraft: BriefDraft & { limitRetries?: string[] } = draft
      const retried = pendingDraft.limitRetries ?? []
      const checks = rows.map(row => ({ ...row, retried: retried.includes(row.symbol) }))
      const latest = await latestDecisions(tx, userId, checks.map(c => c.symbol))
      const places = Math.min(allowance, limits[brief.kind] - checks.filter(countsAgainstLimit).length)
      const plan = planChecks(draft.content, checks, latest, active?.userId === userId ? active : null, places, now, publishBy, jobs)
      if (plan.retries.length) {
        pendingDraft.limitRetries = [...retried, ...plan.retries]
        await tx.update(briefs).set({ draft: pendingDraft }).where(eq(briefs.id, briefId))
      }
      for (const { symbol, ...update } of plan.updates) {
        await tx.update(briefResearch).set(update).where(matching({ briefId, symbol }))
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
  const used = await usedPlaces(tx, eq(briefResearch.briefId, request.briefId))
  if (used >= limits[brief.kind]) throw new ReservationLost()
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
