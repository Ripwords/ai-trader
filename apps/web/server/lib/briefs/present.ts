/** How a brief reads, shared by the Briefs page and the notification. Pure. */
import type { BriefContent, BriefKind, BriefSource, CallAction, EVIDENCE_LEVELS, Market } from '../../../types/briefs'

export const BRIEFS_PER_PAGE = 20

/** The gap the analyst leaves when it fell back to data alone. Nothing else in a brief says so. */
export const DATA_ONLY_GAP = 'The analysis could not be completed.'

export function isDataOnly(content: Pick<BriefContent, 'gaps'>): boolean {
  return content.gaps.includes(DATA_ONLY_GAP)
}

/** What to list as unread. The headline and summary of a data-only brief already say the analysis is missing. */
export function readGaps(content: Pick<BriefContent, 'gaps'>): string[] {
  return content.gaps.filter(g => g && g !== DATA_ONLY_GAP)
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

export function publisherOf(source: Pick<BriefSource, 'publisher' | 'kind'>): string {
  return source.publisher ?? (source.kind === 'filing' ? 'filing' : source.kind === 'data' ? 'market data' : 'unknown publisher')
}

/** "2026-12-19" as "Sat, 19 Dec 2026". */
export function formatLocalDate(date: string): string {
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(date))
}

/** Why an event brief was raised, in the words stored with the event. */
export function describeTrigger(trigger: Record<string, unknown> | null): string | null {
  return typeof trigger?.reason === 'string' ? trigger.reason : null
}
