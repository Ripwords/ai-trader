import type { BriefCallView, BriefListItem, ScorecardView } from '../../server/lib/briefs/read'
import { CALL_HORIZONS, MIN_GRADED_FOR_RATE } from '../../types/briefs'
import { fmtCurrency } from './portfolio-view'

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

/** What to say about a brief that has no content. Null for a finished one. */
export function statusNote({ status, error }: Pick<BriefListItem, 'status' | 'error'>): string | null {
  switch (status) {
    case 'complete': return null
    case 'pending': return error ? `The first try failed (${error}). It is tried once more within a minute.` : 'Waiting to start, usually within a minute.'
    case 'running': return 'Being written now. This can take several minutes.'
    case 'failed': return `Failed: ${error ?? 'it stopped twice without finishing.'}`
    case 'skipped': return `Not written: ${error ?? 'it could not start in time.'}`
  }
}

export function callPriceLine(call: Pick<BriefCallView, 'priceAtCall' | 'currency' | 'standingSince'>, timeZone: string): string {
  const since = call.standingSince ? ` on ${dayInZone(call.standingSince, timeZone)}, which still stands` : ''
  if (call.priceAtCall === null) return `No price was recorded at the call${since}`
  const price = call.currency ? fmtCurrency(call.priceAtCall, call.currency) : String(call.priceAtCall)
  return `${price} at the call${since}`
}

export function proposalLine({ status, side, qty, reason }: NonNullable<BriefCallView['proposal']>): string {
  const order = `order to ${side.toLowerCase()} ${qty.toLocaleString('en-US')}`
  switch (status) {
    case 'pending': return `An ${order} is waiting for your approval.`
    case 'submitting': return `An ${order} is being placed.`
    case 'submitted': return `You approved an ${order}.`
    case 'rejected': return `You rejected an ${order}${reason ? `: ${reason}` : '.'}`
    case 'expired': return `An ${order} expired without an answer.`
    case 'failed': return `An ${order} failed to place.`
  }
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
export function verdictNote(card: Pick<ScorecardView, 'total' | 'ratePct' | 'byAction' | 'waiting' | 'nextVerdictAt'>, timeZone: string, now: Date): string | null {
  if (card.ratePct !== null) return null
  const verdicts = card.total + (card.byAction.hold?.total ?? 0)
  const parts: string[] = []
  if (verdicts === 0 && card.waiting === 0) {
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
