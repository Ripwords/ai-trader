/** How a brief reads, shared by the Briefs page and the notification. Pure. */
import type { BriefContent, BriefFigures, BriefKind, BriefSource, CallAction, EVIDENCE_LEVELS, Market } from '../../../types/briefs'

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

/** News first: what an earlier brief already reported goes last. */
export function newestFirst<T extends { isNew: boolean }>(developments: T[]): T[] {
  return [...developments.filter(d => d.isNew), ...developments.filter(d => !d.isNew)]
}

export const countOf = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

const signedPct = (pct: number) => (pct / 100)
  .toLocaleString('en-US', { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'exceptZero' })

/** Whole units are enough for a glance. */
function signedMoney(amount: number, currency: string): string {
  const whole = Math.round(amount)
  return `${whole > 0 ? '+' : whole < 0 ? '-' : ''}${currency} ${Math.abs(whole).toLocaleString('en-US')}`
}

export interface FigureItem { label: string, value: string, direction: number }

/** The one line of figures: the day, then the movers. Empty when nothing is known. */
export function figureItems(figures: BriefFigures | undefined): FigureItem[] {
  if (!figures) return []
  const { day, movers } = figures
  const pct = day?.changePct ?? null
  const money = day && day.change !== null ? signedMoney(day.change, day.currency) : null
  const value = pct === null ? money : `${signedPct(pct)}${money ? ` (${money})` : ''}`
  const direction = (n: number) => Math.sign(Math.round(n * 100)) || 0
  return [
    ...(value ? [{ label: 'Investments', value, direction: direction(pct ?? day?.change ?? 0) }] : []),
    ...movers.map(m => ({ label: m.symbol, value: signedPct(m.changePct), direction: direction(m.changePct) })),
  ]
}

export function positionOf(symbol: string, figures: BriefFigures | undefined) {
  return figures && Object.hasOwn(figures.positions, symbol) ? figures.positions[symbol]! : null
}

/** What a call does in shares, and the owner's last sale. Only what was read: empty for a buy or an unknown position. */
export function positionNotes(call: { symbol: string, action: CallAction }, figures: BriefFigures | undefined): string[] {
  const position = positionOf(call.symbol, figures)
  if (!position) return []
  const { held, trimShares, lastSale } = position
  const count = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 4 })
  const shares = `${count(held)} ${held === 1 ? 'share' : 'shares'}`
  const notes: string[] = []
  if (held > 0 && call.action === 'sell') notes.push(`closes the position of ${shares}`)
  if (held > 0 && call.action === 'trim') {
    notes.push(trimShares === null
      ? `a third of ${shares} is less than one lot`
      : `sell ${count(trimShares)} of ${shares}${trimShares >= held ? ', closes the position' : ''}`)
  }
  if (lastSale) {
    const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(lastSale.date))
    notes.push(`you sold ${count(lastSale.shares)} on ${day}`)
  }
  return notes
}

/** A full stop after initials or a company suffix does not end the sentence. */
const ABBREVIATION = /(?:\b(?:[A-Za-z]\.)+|\b(?:Inc|Corp|Co|Ltd|vs|No|St|Mr|Ms|Dr)\.)$/

export function firstSentence(text: string): string {
  for (const end of text.matchAll(/[.!?]["'”’)]*(?=\s+\S)/g)) {
    const head = text.slice(0, end.index + end[0].length)
    if (!ABBREVIATION.test(head)) return head
  }
  return text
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
