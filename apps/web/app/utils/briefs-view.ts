import type { BriefCallView, BriefListItem, ScorecardView } from '../../server/lib/briefs/read'
import { briefContentSchema, CALL_HORIZONS, MIN_GRADED_FOR_RATE, type BriefStatus } from '../../types/briefs'
import { utcToZonedLocal } from '../../types/zoned-time'
import { briefTitle } from '../../server/lib/briefs/present'
import { planDelivery, type DeliveryContext } from '../../server/lib/notifications-core'

export const BRIEFS_TABS = [
  { value: 'briefs', label: 'briefs' },
  { value: 'scorecard', label: 'scorecard' },
] as const
export type BriefsTab = typeof BRIEFS_TABS[number]['value']

export function parseBriefsTab(q: unknown): BriefsTab {
  return BRIEFS_TABS.find(t => t.value === q)?.value ?? 'briefs'
}

/** "3 Nov 2026" in the owner's zone. */
export function dayInZone(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso))
}

function checkingNote(checking: BriefListItem['checking']): string {
  if (!checking) return 'The agents are checking the recommendations.'
  if (checking.total === 0) return 'Written. It is published at its set time.'
  return `The agents are checking ${plural(checking.total, 'recommendation', 'recommendations')}, ${checking.done} done.`
}

type BriefState = Pick<BriefListItem, 'status' | 'error' | 'checking' | 'paused'>

/** What to say about a brief that has no content. Null for a finished one. */
export function statusNote({ status, error, checking, paused }: BriefState): string | null {
  if (paused) return 'Paused because briefs are turned off.'
  switch (status) {
    case 'complete': return null
    case 'pending': return error ? `The first try failed (${error}). It is tried once more within a minute.` : 'Waiting to start, usually within a minute.'
    case 'running': return 'Being written now. This can take several minutes.'
    case 'checking': return checkingNote(checking)
    case 'failed': return `Failed: ${error ?? 'it stopped twice without finishing.'}`
    case 'skipped': return `Not written: ${error ?? 'it could not start in time.'}`
  }
}

export const BRIEF_STEPS = ['writing', 'agents checking', 'publishing'] as const

type Progressing = BriefState & Pick<BriefListItem, 'startedAt' | 'publishAt' | 'publishBy'>

function progressNote({ status, error, checking, paused }: BriefState): { step: number, note: string } | null {
  if (paused) return null
  if (status === 'pending') return { step: 0, note: error ? statusNote({ status, error })! : 'Waiting to start. Writing it usually takes a few minutes.' }
  if (status === 'running') return { step: 0, note: 'Being written, usually a few minutes.' }
  if (status !== 'checking') return null
  if (!checking) return { step: 1, note: checkingNote(null) }
  const { total, done } = checking
  if (total === 0) return { step: 2, note: 'Written. No recommendation needs checking.' }
  const recommendations = plural(total, 'recommendation', 'recommendations')
  if (done < total) return { step: 1, note: `${done} of ${recommendations} checked.` }
  return { step: 2, note: `${total > 1 ? 'All ' : ''}${recommendations} checked.` }
}

function publishLine({ publishAt, publishBy }: Progressing, settled: boolean, timeZone: string, now: Date): string | null {
  if (!publishAt || !publishBy) return null
  const held = settled || Date.parse(publishAt) >= Date.parse(publishBy)
  const until = new Date(held ? publishAt : publishBy)
  if (until <= now) return 'Publishes within a minute'
  const time = utcToZonedLocal(until, timeZone).slice(11)
  return held ? `Publishes at ${time}` : `Publishes by ${time}`
}

/** Where an unfinished brief is, as an index into BRIEF_STEPS. Null once it has ended. */
export function briefProgress(brief: Progressing, timeZone: string, now = new Date()): { step: number, note: string, times: string | null } | null {
  const at = progressNote(brief)
  if (!at) return null
  const started = brief.status !== 'pending' && brief.startedAt ? `Started ${utcToZonedLocal(new Date(brief.startedAt), timeZone).slice(11)}` : null
  return { ...at, times: [started, publishLine(brief, at.step === 2, timeZone, now)].filter(Boolean).join(' · ') || null }
}

type Followed = BriefState & Pick<BriefListItem, 'id' | 'kind' | 'market'>

/** What a screen reader should hear after a refresh. Null when nothing changed, so a poll is silent. */
export function progressNews(before: Followed, after: Followed): string | null {
  const was = progressNote(before)
  if (!was || before.id !== after.id) return null
  const title = briefTitle(after.kind, after.market)
  if (after.status === 'complete') return `${title} is ready.`
  const note = progressNote(after)?.note ?? statusNote(after)
  return note === was.note ? null : `${title}: ${note}`
}

/** How else a finished brief arrives, by the rules that send it. */
export function deliveryNote(ctx: DeliveryContext): string | null {
  const plan = planDelivery({ kind: 'brief', emailStatus: 'pending', pushStatus: 'pending' }, ctx)
  const ways = (['email', 'push'] as const).filter(channel => plan[channel].action === 'send')
  return ways.length ? `It also arrives by ${ways.join(' and ')}.` : null
}

/** A quote as recorded: cheap listings trade in fractions of a cent, which the money formatter would round away. */
function quotePrice(price: number, currency: string | null): string {
  const amount = price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
  return currency ? `${currency} ${amount}` : amount
}

export function callPriceLine(call: Pick<BriefCallView, 'priceAtCall' | 'currency' | 'standingSince'>, timeZone: string): string {
  const since = call.standingSince ? `, first made on ${dayInZone(call.standingSince, timeZone)}` : ''
  if (call.priceAtCall === null) return `No price was recorded at the call${since}`
  return `${quotePrice(call.priceAtCall, call.currency)} at the call${since}`
}

export function proposalLine({ status, side, qty, reason, error }: NonNullable<BriefCallView['proposal']>): string {
  const order = `order to ${side.toLowerCase()} ${qty.toLocaleString('en-US')}`
  switch (status) {
    case 'pending': return `An ${order} is waiting for your approval.`
    case 'submitting': return `An ${order} is being placed.`
    case 'submitted': return `You approved an ${order}.`
    case 'rejected': return `You rejected an ${order}${reason ? `: ${reason}` : '.'}`
    case 'expired': return `An ${order} expired without an answer.`
    // Failed means moomoo never confirmed it either way, so the order may exist.
    case 'failed': return `An ${order} may or may not have been placed. Check Orders → Active before trying again.${error ? ` Details: ${error}` : ''}`
  }
}

/** The button to an order waiting for approval. The amount is the order's own, so a buy can show it too. */
export function reviewLabel({ side, qty }: Pick<NonNullable<BriefCallView['proposal']>, 'side' | 'qty'>): string {
  return `review order to ${side.toLowerCase()} ${qty.toLocaleString('en-US')}`
}

const shape = briefContentSchema.shape
/** Anything longer was written before the limits were tightened, and starts clamped. */
export const TEXT_LIMITS = {
  summary: shape.summary.maxLength ?? Infinity,
  meaning: shape.developments.element.shape.meaning.maxLength ?? Infinity,
  reason: shape.calls.element.shape.reason.maxLength ?? Infinity,
}

/** New briefs arrive on a schedule, so the list is worth a slow look even when nothing is being written. */
export function listPollMs(active: boolean): number {
  return active ? 15_000 : 120_000
}

/** Grading runs a few times a day. */
export const SCORECARD_POLL_MS = 300_000

type PolledCall = Pick<BriefCallView, 'action' | 'proposal' | 'standingSince' | 'ownerResponse'>

export function detailPollMs(
  brief: { status: BriefStatus, paused?: boolean, finishedAt: string | null, calls: PolledCall[] } | null | undefined,
  errorStatus: number | undefined, queueOrders = true, now = Date.now(),
): number | null {
  if (errorStatus === 404 || brief?.paused) return null
  if (!brief || brief.status === 'pending' || brief.status === 'running' || brief.status === 'checking') return 30_000
  if (brief.calls.some(c => c.proposal?.status === 'pending' || c.proposal?.status === 'submitting')) return 30_000
  if (!queueOrders || brief.status !== 'complete' || !brief.finishedAt) return null

  // queueBriefOrders drops jobs a day after the first call, even if a later brief repeats it.
  const finished = Date.parse(brief.finishedAt)
  const cutoff = now - 86_400_000
  if (!(finished > cutoff && finished <= now)) return null
  const waiting = brief.calls.some(c => !c.proposal && !c.ownerResponse && c.action !== 'hold' && c.action !== 'no_view'
    && (!c.standingSince || Date.parse(c.standingSince) > cutoff))
  return waiting ? 60_000 : null
}

const signedPct = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(2)}%`

export function gradeLine({ horizon, outcome, symbolReturnPct, benchmarkReturnPct }: BriefCallView['grades'][number]): string {
  const final = horizon === CALL_HORIZONS[CALL_HORIZONS.length - 1]
  const word = outcome === 'flat' ? 'neither right nor wrong' : outcome
  const result = final ? `Verdict: ${word}.` : `${word[0]!.toUpperCase()}${word.slice(1)} so far.`
  return `After ${horizon} sessions: ${signedPct(symbolReturnPct)} against ${signedPct(benchmarkReturnPct)} for its market. ${result}`
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** Why there is no rate yet and when the next verdict lands. Null once a rate can be shown. */
export function verdictNote(card: Pick<ScorecardView, 'total' | 'ratePct' | 'byAction' | 'ungraded' | 'waiting' | 'nextVerdictAt'>, timeZone: string, now: Date): string | null {
  if (card.ratePct !== null) return null
  const verdicts = card.total + (card.byAction.hold?.total ?? 0)
  const parts: string[] = []
  if (verdicts === 0 && card.waiting === 0 && card.ungraded === 0) {
    return `No calls yet. Each buy, add, hold, trim or sell in a brief is judged ${CALL_HORIZONS[CALL_HORIZONS.length - 1]} trading sessions after it is made, about six months.`
  }
  parts.push(verdicts === 0
    ? `No verdicts yet. A call gets its verdict ${CALL_HORIZONS[CALL_HORIZONS.length - 1]} trading sessions after it is made, about six months.`
    : `${plural(verdicts, 'verdict', 'verdicts')} so far. A hit rate is shown from ${MIN_GRADED_FOR_RATE} verdicts on calls made on at least 10 different days; fewer say little. Holds are counted on their own.`)
  if (card.waiting > 0) {
    const due = card.nextVerdictAt && new Date(card.nextVerdictAt) > now ? `expected around ${dayInZone(card.nextVerdictAt, timeZone)}` : 'due any day'
    parts.push(`${plural(card.waiting, 'call is', 'calls are')} waiting; the ${verdicts === 0 ? 'first' : 'next'} verdict is ${due}.`)
  }
  return parts.join(' ')
}
