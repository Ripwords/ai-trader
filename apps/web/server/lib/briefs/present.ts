/** How a brief reads, shared by the Briefs page and the notification. Pure. */
import { DEVELOPMENT_AREAS, type BriefContent, type BriefFigures, type BriefIdeas, type BriefKind, type BriefSource, type CallAction, type EVIDENCE_LEVELS, type Market } from '../../../types/briefs'

export const BRIEFS_PER_PAGE = 20
export const GENERAL_NOTE = 'Not checked by the agents, so no order is queued.'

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

type Named = { symbol: string, action: CallAction }

function ideaBehind(call: Named, ideas: BriefIdeas | undefined) {
  return call.action === 'buy' ? ideas?.shown.find(i => i.symbol === call.symbol) : undefined
}

export function callGroups<T extends Named>(calls: T[], ideas?: BriefIdeas) {
  return {
    decisions: calls.filter(c => c.action !== 'hold' && c.action !== 'no_view' && !ideaBehind(c, ideas)),
    ideas: calls.filter(c => ideaBehind(c, ideas)),
    holds: calls.filter(c => c.action === 'hold'),
    noView: calls.filter(c => c.action === 'no_view'),
  }
}

/** News first: what an earlier brief already reported goes last. */
export function newestFirst<T extends { isNew: boolean }>(developments: T[]): T[] {
  return [...developments.filter(d => d.isNew), ...developments.filter(d => !d.isNew)]
}

const AREA_LABELS = { local: 'Malaysia', global: 'World', holdings: 'Your holdings' }

export function storyGroups(developments: BriefContent['developments'], weekend: boolean) {
  if (!developments.length) return []
  const stories = newestFirst(developments)
  if (!weekend || !stories.some(s => s.area)) return [{ title: 'What happened', stories }]
  return DEVELOPMENT_AREAS.map(area => ({
    title: AREA_LABELS[area], stories: stories.filter(s => (s.area ?? 'holdings') === area),
  })).filter(group => group.stories.length)
}

export const countOf = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

const signedPct = (pct: number) => (pct / 100)
  .toLocaleString('en-US', { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'exceptZero' })

/** Says what share of the holdings a day's move covers. Null when it covers them all. */
export function coverageNote(pct: number | null | undefined): string | null {
  if (pct == null || pct >= 99.995) return null
  return `covers ${Math.min(99, Math.max(1, Math.round(pct)))}% of value`
}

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
  const move = pct === null ? money : `${signedPct(pct)}${money ? ` (${money})` : ''}`
  const coverage = coverageNote(day?.coveragePct)
  const value = move && coverage ? `${move}, ${coverage}` : move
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
    notes.push(lastSale.shares === null ? `you sold some on ${day}` : `you sold ${count(lastSale.shares)} on ${day}`)
  }
  return notes
}

/** The line beside a call: the company and where it stands for a new idea, else what it does to the position. */
export function callNotes(call: Named, figures: BriefFigures | undefined, ideas: BriefIdeas | undefined): string[] {
  const idea = ideaBehind(call, ideas)
  return [...(idea ? [idea.name, idea.watched ? 'on your watchlist' : 'not in your portfolio'] : []), ...positionNotes(call, figures)]
}

/** The debate behind a call, and its page. Null in briefs from before calls were debated. */
export function agentsLine(symbol: string, research: BriefContent['research'], timeZone: string): { text: string, path: string } | null {
  if (!research || !Object.hasOwn(research, symbol)) return null
  const { runId, rating, finishedAt } = research[symbol]!
  const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone }).format(new Date(finishedAt))
  return {
    text: `Agents agree: ${rating.replace('-', ' ')}, ${day}`,
    path: `/research/${encodeURIComponent(symbol)}?run=${encodeURIComponent(runId)}`,
  }
}

/** Why a morning brief has no new idea. A data-only brief looked for none, so it says nothing. */
export function ideasNote(kind: BriefKind, content: Pick<BriefContent, 'gaps' | 'ideas'>): string | null {
  const { ideas } = content
  if (kind !== 'morning' || !ideas || ideas.shown.length > 0 || isDataOnly(content)) return null
  return ideas.screened === null ? 'New ideas could not be looked for today.' : 'No new idea passed today.'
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
