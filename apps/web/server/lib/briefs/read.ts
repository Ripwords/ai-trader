/** What the Briefs page reads, and its one write: asking for a morning brief now. */
import { and, count, desc, eq, gt, inArray, isNull, like, lte, min, ne, or, sql } from 'drizzle-orm'
import { getDb } from '../../../db/client'
import { adviceCalls, adviceGrades, agentRuns, briefResearch, briefs, orderProposals } from '../../../db/schema'
import {
  CALL_HORIZONS, type BriefContent, type BriefKind, type BriefSource, type BriefStatus, type CallHorizon, type CallOutcome, type Market, type OwnerResponse,
} from '../../../types/briefs'
import { utcToZonedLocal } from '../../../types/zoned-time'
import type { ProposalStatus } from '../order-proposals'
import { BRIEFS_PER_PAGE, describeTrigger } from './present'
import { getScorecard } from './scorecard'
import { EXPIRY_MINUTES } from './slots'
import { inProgress } from './store'

/** How far an unfinished brief is. What is being checked stays private. */
interface BriefProgressFields {
  paused?: boolean
  checking?: { total: number, done: number } | null
  startedAt: string | null
  /** Not before this time. Null until the brief is written. */
  publishAt?: string | null
  /** The latest it waits for the agents. Null until the brief is written. */
  publishBy?: string | null
}

export interface BriefListItem extends BriefProgressFields {
  id: string
  kind: BriefKind
  market: Market | null
  localDate: string
  status: BriefStatus
  dueAt: string
  finishedAt: string | null
  error: string | null
  headline: string | null
  /** Calls to buy, add, trim or sell. */
  decisions: number
}

export interface BriefPage {
  briefs: BriefListItem[]
  total: number
  /** Kinds that exist, so a filter is offered only when there is something to choose. */
  kinds: BriefKind[]
  /** The brief that finished last, whatever the filter and page. */
  latestId: string | null
  /** Waiting or being written now. */
  active: BriefListItem[]
  /** The newest morning brief, when it failed. */
  failedMorning: BriefListItem | null
}

const checking = sql<{ total: number, done: number } | null>`case when ${briefs.status} = 'checking' then (
  select json_build_object('total', count(*), 'done', count(*) filter (where r.error is not null or a.status <> 'running'))
  from ${briefResearch} r left join ${agentRuns} a on r.run_id = a.id where r.brief_id = ${briefs}.id
) end`

const listed = {
  checking,
  id: briefs.id, kind: briefs.kind, market: briefs.market, localDate: briefs.localDate, status: briefs.status,
  dueAt: briefs.dueAt, startedAt: briefs.startedAt, publishAt: briefs.publishAt, publishBy: briefs.publishBy,
  finishedAt: briefs.finishedAt, error: briefs.error,
  headline: sql<string | null>`${briefs.content}->>'headline'`,
  decisions: sql<number>`(select count(*)::int from jsonb_array_elements(${briefs.content}->'calls') c
    where c->>'action' in ('buy', 'add', 'trim', 'sell'))`,
}

type Times = 'startedAt' | 'publishAt' | 'publishBy' | 'finishedAt'
type Listed = Omit<BriefListItem, 'dueAt' | Times> & { dueAt: Date } & Record<Times, Date | null>

function item(row: Listed): BriefListItem {
  return {
    ...row,
    dueAt: row.dueAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    publishAt: row.publishAt?.toISOString() ?? null,
    publishBy: row.publishBy?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
  }
}

export async function listBriefPage(page: number, kind: BriefKind | null, now = new Date()): Promise<BriefPage> {
  const db = getDb()
  const where = kind ? eq(briefs.kind, kind) : undefined
  const newest = [desc(briefs.dueAt), desc(briefs.id)]
  // Picked by id first: sorting the full rows would unpack the content of every brief, not just the ones shown.
  const shown = db.select({ id: briefs.id }).from(briefs).where(where).orderBy(...newest).limit(BRIEFS_PER_PAGE).offset((page - 1) * BRIEFS_PER_PAGE)
  const lastMorning = db.select({ id: briefs.id }).from(briefs)
    .where(and(eq(briefs.kind, 'morning'), inArray(briefs.status, ['complete', 'failed']))).orderBy(...newest).limit(1)
  const [rows, totals, kinds, latest, active, morning] = await Promise.all([
    db.select(listed).from(briefs).where(inArray(briefs.id, shown)).orderBy(...newest),
    db.select({ n: count() }).from(briefs).where(where),
    db.selectDistinct({ kind: briefs.kind }).from(briefs),
    db.select({ id: briefs.id }).from(briefs).where(eq(briefs.status, 'complete')).orderBy(desc(briefs.finishedAt), desc(briefs.id)).limit(1),
    db.select(listed).from(briefs).where(inProgress(now)).orderBy(briefs.dueAt).limit(10),
    db.select(listed).from(briefs).where(inArray(briefs.id, lastMorning)),
  ])
  return {
    briefs: rows.map(item),
    total: totals[0]?.n ?? 0,
    kinds: kinds.map(k => k.kind),
    latestId: latest[0]?.id ?? null,
    active: active.map(item),
    failedMorning: morning[0]?.status === 'failed' ? item(morning[0]) : null,
  }
}

export interface BriefCallView {
  symbol: string
  action: BriefContent['calls'][number]['action']
  confidence: number
  reason: string
  invalidation: string
  sourceIds: string[]
  priceAtCall: number | null
  currency: string | null
  /** When the call was first made, if an earlier brief made it and it still stood. */
  standingSince: string | null
  ownerResponse: OwnerResponse | null
  grades: { horizon: CallHorizon, outcome: CallOutcome, symbolReturnPct: number, benchmarkReturnPct: number }[]
  proposal: { status: ProposalStatus, side: 'BUY' | 'SELL', qty: number, reason: string | null, error: string | null } | null
}

export interface BriefDetail extends BriefProgressFields {
  id: string
  kind: BriefKind
  market: Market | null
  localDate: string
  status: BriefStatus
  dueAt: string
  finishedAt: string | null
  error: string | null
  /** Why an event brief was raised. */
  trigger: string | null
  content: Omit<BriefContent, 'calls'> | null
  /** The brief's calls, joined with what the app recorded about each. */
  calls: BriefCallView[]
  sources: BriefSource[]
}

type CallRow = Pick<typeof adviceCalls.$inferSelect, 'briefId' | 'symbol' | 'action' | 'createdAt' | 'supersededAt'>

/**
 * The recorded call behind one line of a brief. Repeating an action records
 * nothing new, so the row may belong to the earlier brief that first made it.
 */
export function recordedCall<T extends CallRow>(
  call: Pick<CallRow, 'symbol' | 'action'>, brief: { id: string, finishedAt: Date | null }, rows: T[],
): T | null {
  const same = rows.filter(r => r.symbol === call.symbol && r.action === call.action)
  const own = same.find(r => r.briefId === brief.id)
  const at = brief.finishedAt
  if (own || !at) return own ?? null
  return same.find(r => r.createdAt <= at && (!r.supersededAt || r.supersededAt > at)) ?? null
}

function withoutCalls({ calls: _calls, ...content }: BriefContent): BriefDetail['content'] {
  return content
}

export async function getBriefDetail(id: string, now = new Date()): Promise<BriefDetail | null> {
  const db = getDb()
  const [brief] = await db.select({
    id: briefs.id, kind: briefs.kind, market: briefs.market, localDate: briefs.localDate, status: briefs.status,
    dueAt: briefs.dueAt, startedAt: briefs.startedAt, finishedAt: briefs.finishedAt, error: briefs.error,
    content: briefs.content, sources: briefs.sources, trigger: briefs.trigger, checking,
    publishAt: briefs.publishAt, publishBy: briefs.publishBy,
  }).from(briefs).where(eq(briefs.id, id)).limit(1)
  if (!brief) return null
  const calls = brief.content?.calls ?? []
  const symbols = [...new Set(calls.map(c => c.symbol))]
  const at = brief.finishedAt
  // recordedCall picks from these; without the bound, every old call on the symbol would be read.
  const standing = at ? and(lte(adviceCalls.createdAt, at), or(isNull(adviceCalls.supersededAt), gt(adviceCalls.supersededAt, at))) : undefined
  const rows = symbols.length
    ? await db.select().from(adviceCalls).leftJoin(orderProposals, eq(adviceCalls.proposalId, orderProposals.id))
      .where(and(inArray(adviceCalls.symbol, symbols), or(eq(adviceCalls.briefId, brief.id), standing))).then(found => found.map(r => ({ ...r.advice_calls, proposal: r.order_proposals })))
    : []
  const matched = calls.map(call => ({ call, row: recordedCall(call, brief, rows) }))
  const callIds = matched.flatMap(m => m.row?.id ?? [])
  const grades = callIds.length
    ? await db.select().from(adviceGrades).where(inArray(adviceGrades.callId, callIds)).orderBy(adviceGrades.horizon)
    : []

  return {
    checking: brief.checking,
    id: brief.id, kind: brief.kind, market: brief.market, localDate: brief.localDate, status: brief.status, error: brief.error,
    dueAt: brief.dueAt.toISOString(),
    startedAt: brief.startedAt?.toISOString() ?? null,
    publishAt: brief.publishAt?.toISOString() ?? null,
    publishBy: brief.publishBy?.toISOString() ?? null,
    finishedAt: brief.finishedAt?.toISOString() ?? null,
    trigger: brief.status === 'checking' ? null : describeTrigger(brief.trigger),
    content: brief.content && withoutCalls(brief.content),
    sources: brief.sources,
    calls: matched.map(({ call, row }) => ({
      ...call,
      priceAtCall: row?.priceAtCall ?? null,
      currency: row?.currency ?? null,
      ownerResponse: row?.ownerResponse ?? null,
      standingSince: row && row.briefId !== brief.id ? row.createdAt.toISOString() : null,
      grades: grades.filter(g => g.callId === row?.id)
        .map(({ horizon, outcome, symbolReturnPct, benchmarkReturnPct }) => ({ horizon, outcome, symbolReturnPct, benchmarkReturnPct })),
      proposal: row?.proposal
        ? {
            // The list turns stale rows expired when it is read; this page may be read first.
            status: row.proposal.status === 'pending' && row.proposal.expiresAt <= now ? 'expired' : row.proposal.status as ProposalStatus,
            side: row.proposal.side as 'BUY' | 'SELL',
            qty: row.proposal.qty,
            reason: row.proposal.decisionReason,
            error: row.proposal.error,
          }
        : null,
    })),
  }
}

/**
 * Adds a morning brief for the next tick to claim. Its key differs from the
 * scheduled one, so today's still runs. A morning brief already in progress
 * is returned instead of adding a second.
 */
export async function requestMorningBrief(timezone: string, now = new Date()): Promise<{ id: string, added: boolean }> {
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('briefs:run'))`)
    // A lost first lease still has one attempt left. Make that retry visible to the requester.
    const [retry] = await tx.update(briefs).set({ status: 'pending', leaseUntil: null }).where(and(
      like(briefs.slotKey, 'morning:NOW:%'), eq(briefs.status, 'running'), lte(briefs.leaseUntil, now),
      eq(briefs.attempts, 1), gt(briefs.dueAt, new Date(+now - EXPIRY_MINUTES.morning * 60_000)),
    )).returning({ id: briefs.id })
    if (retry) return { id: retry.id, added: false }
    const [open] = await tx.select({ id: briefs.id }).from(briefs)
      .where(and(eq(briefs.kind, 'morning'), inProgress(now))).limit(1)
    if (open) return { id: open.id, added: false }
    const [row] = await tx.insert(briefs).values({
      slotKey: `morning:NOW:${now.toISOString()}`, kind: 'morning', market: null,
      localDate: utcToZonedLocal(now, timezone).slice(0, 10), dueAt: now,
    }).returning({ id: briefs.id })
    if (!row) throw new Error('failed to add the brief')
    return { id: row.id, added: true }
  })
}

const DAY = 86_400_000
/** The scorecard counts a call as ungraded once it is this old without a verdict. */
const UNGRADED_AFTER_DAYS = 190
/** 126 sessions in calendar days, at about 252 sessions a year. */
const VERDICT_DAYS = 183

export interface ScorecardView extends Omit<Awaited<ReturnType<typeof getScorecard>>, 'sizedCalls'> {
  /** Calls still inside their 126 sessions. */
  waiting: number
  nextVerdictAt: string | null
  /** What following the sized calls was worth against doing nothing, one line per currency. */
  worth: { currency: string, value: number, calls: number }[]
}

export function worthByCurrency(sized: Awaited<ReturnType<typeof getScorecard>>['sizedCalls']): ScorecardView['worth'] {
  const totals = new Map<string, { currency: string, value: number, calls: number }>()
  for (const { action, currency, value } of sized) {
    if (action === 'hold') continue
    const line = totals.get(currency) ?? { currency, value: 0, calls: 0 }
    totals.set(currency, { currency, value: line.value + value, calls: line.calls + 1 })
  }
  return [...totals.values()].sort((a, b) => a.currency.localeCompare(b.currency))
}

export async function getScorecardView(now = new Date()): Promise<ScorecardView> {
  const verdict = CALL_HORIZONS[CALL_HORIZONS.length - 1]!
  const [{ sizedCalls, ...card }, [open]] = await Promise.all([
    getScorecard(now),
    getDb().select({ n: count(), oldest: min(adviceCalls.createdAt) }).from(adviceCalls)
      .leftJoin(adviceGrades, and(eq(adviceCalls.id, adviceGrades.callId), eq(adviceGrades.horizon, verdict)))
      .where(and(ne(adviceCalls.action, 'no_view'), isNull(adviceGrades.callId), gt(adviceCalls.createdAt, new Date(+now - UNGRADED_AFTER_DAYS * DAY)))),
  ])
  return {
    ...card,
    waiting: open?.n ?? 0,
    nextVerdictAt: open?.oldest ? new Date(+open.oldest + VERDICT_DAYS * DAY).toISOString() : null,
    worth: worthByCurrency(sizedCalls),
  }
}
