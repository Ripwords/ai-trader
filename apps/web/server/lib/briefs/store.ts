import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, not, notExists, or, sql } from 'drizzle-orm'
import { getDb } from '../../../db/client'
import { adviceCalls, appSettings, briefResearch, briefs, orderProposals } from '../../../db/schema'
import type { BriefContent, BriefSettings, BriefSlot, BriefSource, BriefView } from '../../../types/briefs'
import { appPublicUrl, enqueueNotification } from '../notifications'
import { briefMessage } from './message'
import { filterDraft, needsCheck, publicationWindow, type WrittenBrief } from './support'
import { EXPIRY_MINUTES, MORNING_LEAD_MS, type SlotPlan } from './slots'

export type ClaimedBrief = typeof briefs.$inferSelect
export type BriefTransaction = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0]
export type NewCall = Omit<typeof adviceCalls.$inferInsert, 'briefId'>
export interface BriefResult {
  content: BriefContent
  sources: BriefSource[]
}
type Publish = (tx: BriefTransaction) => Promise<void>

export interface RunBriefDeps {
  signal: AbortSignal
  settings: BriefSettings
  timezone: string
  finish: (draft: WrittenBrief) => Promise<boolean>
  skip: (reason: string) => Promise<boolean>
}
export type BriefRunner = (brief: ClaimedBrief, deps: RunBriefDeps) => Promise<void>

export const LEASE_MS = 5 * 60_000
const MAX_ATTEMPTS = 2

function leased(now: Date) {
  return and(eq(briefs.status, 'running'), gt(briefs.leaseUntil, now))
}

function available(now: Date) {
  return or(eq(briefs.status, 'pending'), and(eq(briefs.status, 'running'), lte(briefs.leaseUntil, now)))
}

const expiry = { ...EXPIRY_MINUTES, event: 60 }

function expired(now: Date) {
  return or(...Object.entries(expiry).map(([kind, minutes]) =>
    and(eq(briefs.kind, kind as keyof typeof expiry), lte(briefs.dueAt, new Date(+now - minutes * 60_000)))))
}

export function inProgress(now: Date) {
  return or(and(eq(briefs.status, 'pending'), not(expired(now)!)), leased(now), eq(briefs.status, 'checking'))
}

export type EventSlot = BriefSlot & { kind: 'event', trigger: Record<string, unknown> }

export async function insertEvent(slot: EventSlot) {
  return getDb().transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`briefs:events:${slot.localDate}`}))`)
    const today = await tx.select({ key: briefs.slotKey }).from(briefs)
      .where(and(eq(briefs.kind, 'event'), eq(briefs.localDate, slot.localDate)))
    if (today.some(row => row.key === slot.slotKey)) return 'duplicate' as const
    if (today.length >= 3) return 'dropped' as const
    await tx.insert(briefs).values(slot)
    return 'inserted' as const
  })
}

export async function planBriefs(plan: SlotPlan, now = new Date()): Promise<number> {
  const db = getDb()
  const rows = [
    ...plan.due,
    ...plan.expired.map(slot => ({ ...slot, status: 'skipped' as const, finishedAt: now })),
  ]
  const added = rows.length ? await db.insert(briefs).values(rows)
    .onConflictDoNothing({ target: briefs.slotKey }).returning({ id: briefs.id }) : []

  // A restart can strand yesterday's work outside today's planning window.
  await db.update(briefs).set({
    status: sql`case when ${briefs.attempts} >= ${MAX_ATTEMPTS} then 'failed' else 'skipped' end`,
    leaseUntil: null,
    finishedAt: now,
  }).where(and(available(now), or(expired(now), gte(briefs.attempts, MAX_ATTEMPTS))))
  return added.length
}

export async function claimBrief(now = new Date()): Promise<ClaimedBrief | null> {
  return getDb().transaction(async tx => {
    // Serialize candidate selection even if another planner inserts an earlier
    // slot between two ticks. The UPDATE gets a fresh snapshot after the lock.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('briefs:run'))`)
    const due = or(lte(briefs.dueAt, now), and(eq(briefs.kind, 'morning'), lte(briefs.dueAt, new Date(+now + MORNING_LEAD_MS))))
    const next = tx.select({ id: briefs.id }).from(briefs)
      .where(and(available(now), due, lt(briefs.attempts, MAX_ATTEMPTS), not(expired(now)!)))
      .orderBy(asc(briefs.dueAt), asc(briefs.slotKey)).limit(1)
    const live = tx.select({ id: briefs.id }).from(briefs).where(gt(briefs.leaseUntil, now))
    const [row] = await tx.update(briefs).set({
      status: 'running',
      attempts: sql`${briefs.attempts} + 1`,
      claimGeneration: sql`${briefs.claimGeneration} + 1`,
      leaseUntil: new Date(+now + LEASE_MS),
      startedAt: now,
      error: null,
    }).where(and(eq(briefs.id, next), available(now), notExists(live))).returning()
    return row ?? null
  })
}

function ownsLease(brief: ClaimedBrief, now: Date) {
  return and(eq(briefs.id, brief.id), eq(briefs.claimGeneration, brief.claimGeneration), leased(now))
}

export async function renewBriefLease(brief: ClaimedBrief, now = new Date()): Promise<boolean> {
  const rows = await getDb().update(briefs).set({ leaseUntil: new Date(+now + LEASE_MS) })
    .where(ownsLease(brief, now)).returning({ id: briefs.id })
  return rows.length > 0
}

export async function stageBrief(brief: ClaimedBrief, draft: WrittenBrief, now = new Date()): Promise<boolean> {
  const window = publicationWindow(brief, now)
  const symbols = new Set(draft.content.calls.filter(needsCheck).map(c => c.symbol))
  if (!symbols.size && now >= window.publishAt) {
    const result = filterDraft(draft, new Map())
    return finishBrief(brief, result, async tx => {
      await recordCalls(tx, brief.id, result.calls, now)
    }, now)
  }
  return getDb().transaction(async tx => {
    const rows = await tx.update(briefs).set({
      status: 'checking', leaseUntil: null, draft, ...window,
    }).where(ownsLease(brief, now)).returning({ id: briefs.id })
    if (!rows.length) return false
    if (symbols.size) await tx.insert(briefResearch).values([...symbols].map(symbol => ({ briefId: brief.id, symbol, createdAt: now })))
    return true
  })
}

export async function finishBrief(
  brief: ClaimedBrief, result: BriefResult, publish: Publish, now = new Date(),
  db: ReturnType<typeof getDb> | BriefTransaction = getDb(),
  timezone?: string,
): Promise<boolean> {
  const eligible = brief.status === 'checking'
    ? and(eq(briefs.id, brief.id), eq(briefs.status, 'checking'), lte(briefs.publishAt, now))
    : ownsLease(brief, now)
  return db.transaction(async tx => {
    const rows = await tx.update(briefs).set({
      status: 'complete', draft: null, content: result.content, sources: result.sources, finishedAt: now, leaseUntil: null,
    }).where(eligible).returning({ id: briefs.id })
    if (!rows.length) return false
    await publish(tx)
    await enqueueNotification(briefMessage({ ...brief, ...result }, appPublicUrl(), timezone), tx)
    return true
  })
}

async function release(brief: ClaimedBrief, status: 'pending' | 'failed' | 'skipped', error: string, now: Date) {
  const rows = await getDb().update(briefs).set({
    status, error, leaseUntil: null, finishedAt: status === 'pending' ? null : now,
  }).where(ownsLease(brief, now)).returning({ id: briefs.id })
  return rows.length > 0
}

export function failBrief(brief: ClaimedBrief, error: string, now = new Date()) {
  return release(brief, brief.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', error, now)
}

export function skipBrief(brief: ClaimedBrief, reason: string, now = new Date()) {
  return release(brief, 'skipped', reason, now)
}

function view(row: ClaimedBrief): BriefView {
  const { id, kind, market, localDate, status, content, sources, error, createdAt, finishedAt } = row
  return {
    id, kind, market, localDate, status, content, sources, error,
    createdAt: createdAt.toISOString(), finishedAt: finishedAt?.toISOString() ?? null,
  }
}

export async function listBriefs(limit = 100): Promise<BriefView[]> {
  const rows = await getDb().select().from(briefs).orderBy(desc(briefs.dueAt), desc(briefs.id)).limit(limit)
  return rows.map(view)
}

export async function getBrief(id: string): Promise<BriefView | null> {
  const [row] = await getDb().select().from(briefs).where(eq(briefs.id, id)).limit(1)
  return row ? view(row) : null
}

export async function latestCompletedBrief(before: Date): Promise<BriefView | null> {
  const [row] = await getDb().select().from(briefs)
    .where(and(eq(briefs.status, 'complete'), lt(briefs.finishedAt, before)))
    .orderBy(desc(briefs.finishedAt)).limit(1)
  return row ? view(row) : null
}

export function openCalls() {
  return getDb().select().from(adviceCalls).where(isNull(adviceCalls.supersededAt))
}

export async function recordCalls(tx: BriefTransaction, briefId: string, calls: NewCall[], now = new Date()) {
  // A writer and a checker can both publish the first call on a symbol, when there is no row to lock yet.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('briefs:publish'))`)
  // Queueing locks the same call before linking its order. Whichever runs second sees the other's work.
  const open = await tx.select().from(adviceCalls)
    .where(and(isNull(adviceCalls.supersededAt), inArray(adviceCalls.symbol, calls.map(c => c.symbol)))).for('update')
  const bySymbol = new Map(open.map(c => [c.symbol, c]))
  const repeats = open.filter(prior => !prior.proposalId && prior.action !== 'hold'
    && calls.some(c => c.symbol === prior.symbol && c.action === prior.action))
  const evidence = repeats.length
    ? await tx.select({ id: briefs.id, research: sql<BriefContent['research']>`${briefs.content}->'research'` }).from(briefs)
      .where(inArray(briefs.id, [briefId, ...repeats.map(c => c.briefId)]))
    : []
  const research = new Map(evidence.map(b => [b.id, b.research]))
  const added = []
  for (const call of calls) {
    if (call.action === 'no_view') continue
    const prior = bySymbol.get(call.symbol)
    const newlyBacked = prior && !prior.proposalId && !research.get(prior.briefId)?.[call.symbol]
      && research.get(briefId)?.[call.symbol]
    if (prior?.action === call.action && !newlyBacked) {
      if (prior.proposalId) {
        await tx.update(orderProposals).set({ rationale: call.reason })
          .where(and(eq(orderProposals.id, prior.proposalId), eq(orderProposals.source, 'brief'),
            eq(orderProposals.status, 'pending'), gt(orderProposals.expiresAt, now)))
      }
      continue
    }
    if (prior) {
      await tx.update(adviceCalls).set({ supersededAt: now }).where(eq(adviceCalls.id, prior.id))
      if (prior.proposalId) {
        await tx.update(orderProposals).set({ status: 'expired', decidedAt: now, decisionReason: 'Superseded by a later brief' })
          .where(and(eq(orderProposals.id, prior.proposalId), eq(orderProposals.source, 'brief'), eq(orderProposals.status, 'pending')))
      }
    }
    const [row] = await tx.insert(adviceCalls).values({ ...call, briefId, createdAt: now }).returning()
    if (!row) throw new Error('failed to record advice call')
    bySymbol.set(call.symbol, row)
    added.push(row)
  }
  // A crash after publishing must leave durable work for the next order sweep.
  const jobs = added.filter(c => c.action !== 'hold').map(c => ({ key: `brief:order:${c.id}`, value: { callId: c.id } }))
  if (jobs.length) await tx.insert(appSettings).values(jobs)
  return added
}
