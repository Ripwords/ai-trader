/** How a brief reads, shared by the Briefs page and the notification. Pure. */
import { z } from 'zod'
import type { BriefContent, BriefKind, CallAction, EVIDENCE_LEVELS, Market } from '../../../types/briefs'

export const BRIEFS_PER_PAGE = 20

/** The gap the analyst leaves when it fell back to data alone. Nothing else in a brief says so. */
export const DATA_ONLY_GAP = 'The analysis could not be completed.'

export function isDataOnly(content: Pick<BriefContent, 'gaps'>): boolean {
  return content.gaps.includes(DATA_ONLY_GAP)
}

export function briefTitle(kind: BriefKind, market: Market | null): string {
  switch (kind) {
    case 'morning': return 'Morning brief'
    case 'event': return 'Event brief'
    case 'market_open': return `${market ?? 'Market'} open`
    case 'midday': return `${market ?? 'Market'} midday`
    case 'market_close': return `${market ?? 'Market'} close`
  }
}

export const ACTION_LABELS: Record<CallAction, string> = {
  buy: 'Buy', add: 'Add', hold: 'Hold', trim: 'Trim', sell: 'Sell', no_view: 'No view',
}

export const EVIDENCE_LABELS: Record<typeof EVIDENCE_LEVELS[number], string> = {
  confirmed: 'Confirmed', reported: 'Reported', speculative: 'Speculative',
}

export function callGroups<T extends { action: CallAction }>(calls: T[]) {
  return {
    decisions: calls.filter(c => c.action !== 'hold' && c.action !== 'no_view'),
    holds: calls.filter(c => c.action === 'hold'),
    noView: calls.filter(c => c.action === 'no_view'),
  }
}

/** Source links come from feeds, so anything but a web address is dropped. */
export function safeHref(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null
  }
  catch {
    return null
  }
}

/** "2026-12-19" as "Sat, 19 Dec 2026". */
export function formatLocalDate(date: string): string {
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(date))
}

const triggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('move'), symbol: z.string(), movePct: z.number(), impactPct: z.number() }),
  z.object({ type: z.literal('drawdown'), changePct: z.number() }),
  z.object({ type: z.literal('filing'), symbol: z.string(), filings: z.array(z.object({ form: z.string() })).min(1) }),
])

const signedPct = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(2)}%`

/** Why an event brief was raised. Null for a scheduled brief or a trigger this version does not know. */
export function describeTrigger(trigger: Record<string, unknown> | null): string | null {
  const parsed = triggerSchema.safeParse(trigger)
  if (!parsed.success) return null
  const t = parsed.data
  switch (t.type) {
    case 'move': return `${t.symbol} moved ${signedPct(t.movePct)} today, well beyond its usual daily range, and moved the investments total by ${signedPct(t.impactPct)}.`
    case 'drawdown': return `The investments total is down ${Math.abs(t.changePct).toFixed(2)}% today.`
    case 'filing': return `${t.symbol} filed ${t.filings.map(f => f.form).join(', ')} with the SEC.`
  }
}
