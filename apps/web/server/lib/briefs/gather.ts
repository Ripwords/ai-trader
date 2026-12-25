import type { BriefContent, BriefIdeas, BriefFigures, BriefKind, BriefView, CallAction, Market } from '../../../types/briefs'
import type { TtmCashflow } from '../cashflow-series'
import type { ContextualNews, MacroNews } from '../contextual-news'
import type { EarningsSurprise } from '../earnings-surprise'
import type { FedRelease } from '../fed-releases'
import { getHeadlines, localCountry, type NewsArea } from '../headlines'
import type { FullPortfolio } from '../holdings'
import type { BrokerSnapshot, InvestmentPortfolio, InvestmentPosition } from '../investment-portfolio'
import { buildPlanningSummary, type PlanningSettings, type PlanningSummary } from '../planning'
import type { NewsResult } from '../search'
import type { RecentFiling } from '../sec-edgar'
import { untilAborted, within } from '../within'
import { toYahooSymbol, type FinancialMetrics } from '../yahoo'
import { isWeekendBrief } from './calendar'
import { EvidenceBook, parseWhen, type EvidenceStore, type RawEvidence } from './evidence'
import { candidateFor, excludedIssuer, portfolioExclusions, readCandidate, recentExclusions, SCREEN_KEY, type Candidate } from './ideas'
import { symbolKey } from './listing'
import { coverageNote } from './present'
import { boardLot, describeTrades, tradesBySymbol, type PositionEvidence, type Trade } from './positions'
import { mentionsSymbol } from './subjects'
import { describeDebate, describeIdea, describeValuation, type LatestDebate } from './valuation'

/** What the analyst is asked for: the part of a claimed brief it needs. */
export interface BriefRequest {
  kind: BriefKind
  /** Null for the morning brief and for portfolio-wide events. */
  market: Market | null
  localDate: string
  /** The owner's IANA timezone. */
  timezone: string
  /** What raised an event brief. `symbol` is null when it was the whole portfolio. */
  trigger: { symbol: string | null; reason: string; filings?: RecentFiling[] } | null
  /** What the caller already knows could not be read, such as the index used to detect a holiday. */
  knownGaps?: readonly string[]
}

export type PreviousBrief = Pick<BriefView, 'kind' | 'market' | 'localDate' | 'finishedAt' | 'content' | 'sources'>

export interface OpenCall {
  symbol: string
  action: CallAction
  confidence: number
  reason: string
  invalidation: string
  priceAtCall: number | null
  currency: string | null
  createdAt: string
}

/** What earlier briefs left behind. */
export interface BriefHistory {
  /** Completed briefs of any kind, newest first. */
  previousBriefs(limit: number): Promise<PreviousBrief[]>
  /** Calls not yet superseded. */
  openCalls(): Promise<OpenCall[]>
  /** The track record in words, or null before any call is graded. */
  scorecard(): Promise<string | null>
}

/** Every outside read a brief makes. Each throws, or never answers, when it fails. */
export interface GatherSources {
  ideaScreen(): Promise<{ at: Date; candidates: Candidate[] } | null>
  ideaExclusions(now: Date): Promise<string[]>
  watchlist(): Promise<string[]>
  lookupIdea(symbol: string, now: Date): Promise<Candidate | null>
  investments(): Promise<InvestmentPortfolio>
  fills(args: { acc_id: string; trd_env: 'REAL'; start: string; end: string }): Promise<Trade[]>
  lotSize(symbol: string): Promise<number | null>
  netWorth(): Promise<FullPortfolio>
  planSettings(): Promise<PlanningSettings>
  memories(): Promise<string[]>
  news(args: { symbol: string; companyName?: string; angles: boolean }): Promise<ContextualNews>
  headlines: typeof getHeadlines
  macroNews(market: Market): Promise<MacroNews>
  /** Null when the company does not file with the SEC. */
  filings(symbol: string, since: string): Promise<RecentFiling[] | null>
  filingText(filing: RecentFiling): Promise<string>
  /** Null for a security with no earnings, such as an ETF. */
  earnings(symbol: string): Promise<EarningsSurprise | null>
  /** Valuation, growth and quality figures of a company, or the few that a fund has. */
  fundamentals(symbol: string): Promise<FinancialMetrics>
  ttmCashflow(symbol: string): Promise<TtmCashflow | null>
  /** Null when no debate about the symbol ever completed. */
  debate(symbol: string): Promise<LatestDebate | null>
  fedReleases(since: Date): Promise<FedRelease[]>
}

export interface GatherDeps {
  sources: GatherSources
  evidence: EvidenceStore
  history: BriefHistory
  now: Date
  /** Aborted when the brief's lease is gone. Gathering then rejects at once. */
  signal?: AbortSignal
  /** When the analysis must be over, in epoch milliseconds. Gathering starts no read that leaves it no time. */
  deadline?: number
}

export interface Quote {
  price: number
  previousClose: number | null
  currency: string | null
  changePct: number | null
}

export interface Mover {
  symbol: string
  changePct: number
  /** Percentage points this holding added to the investments' move. Null without an exchange rate. */
  contributionPct: number | null
}

export interface Dossier {
  brief: BriefRequest
  now: Date
  /** moomoo live. Null when it could not be read. */
  investments: InvestmentPortfolio | null
  /** Ghostfolio. Null when it could not be read. Never added to investments. */
  netWorth: FullPortfolio | null
  plan: PlanningSummary | null
  monthlyContribution: number | null
  /** Null when the settings could not be read: then nothing may be traded. */
  lockedSymbols: readonly string[] | null
  positions: Map<string, PositionEvidence>
  movers: Mover[]
  upcoming: Array<{ symbol: string; date: string }>
  memories: string[]
  previous: PreviousBrief[]
  openCalls: OpenCall[]
  scorecard: string | null
  /** By moomoo symbol, each read during this brief. Quotes the analyst looks up are added here. */
  quotes: Map<string, Quote>
  /** Symbols looked up or raised by a trigger. A brief may name them, not make a call on them. */
  mentions: Set<string>
  /** Company names by symbol, from the tracker and from quotes looked up. */
  names: Map<string, string>
  ideas?: {
    candidates: Map<string, Candidate>
    summary(calls: BriefContent['calls']): BriefIdeas
    lookup(symbol: string): Promise<Candidate | null>
    register(candidate: Candidate): string
  }
  book: EvidenceBook
  triggerSourceIds: string[]
  gaps: string[]
}

const DAY_MS = 86_400_000
const PARALLEL_READS = 4
const NEWS_DAYS = 4
const FILING_DAYS = 7
const FED_DAYS = 10
const MAX_HOLDINGS_SEARCHED = 20
const MAX_FOCUS = 3
/** A move this large earns the sector and peer queries that can explain it. */
const FOCUS_MOVE_PCT = 2
/** Feeds are newest first, so a few hours of small stories must not push out the day's big one. */
const NEWS_PER_AREA = 25
const NEWS_PER_HOLDING = 4
const NEWS_PER_FOCUS = 8
/** Asked for per search. More than is kept, because copies fold. */
const NEWS_RESULTS = 15
const MAX_FILING_TEXTS = 6
const EARNINGS_SOON_DAYS = 14
const EARNINGS_RECENT_DAYS = 7
const PREVIOUS_BRIEFS = 8

const DATABASE_MS = 8_000
const ACCOUNTS_MS = 45_000
const NEWS_MS = 25_000
const FILINGS_MS = 25_000
const EARNINGS_MS = 15_000
const FUNDAMENTALS_MS = 20_000
/** No per-holding read starts after this, so one slow provider cannot use up the brief's time. */
const HOLDINGS_BUDGET_MS = 120_000

const MARKET_OF_PREFIX: Record<string, Market> = { US: 'US', HK: 'HK', SG: 'SG', MY: 'MY', SH: 'CN', SZ: 'CN', JP: 'JP' }

export function marketOf(symbol: string): Market | null {
  return MARKET_OF_PREFIX[symbol.split('.')[0] ?? ''] ?? null
}

/** The ticker as the owner knows it: NVDA, 0700.HK. */
const ticker = (symbol: string): string => toYahooSymbol(symbol)

const amount = (n: number, currency: string | null): string =>
  `${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}${currency ? ` ${currency}` : ''}`
const percent = (n: number): string => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`
const isoDay = (d: Date): string => d.toISOString().slice(0, 10)

function nameList(symbols: readonly string[]): string {
  const shown = symbols.slice(0, 8).map(ticker).join(', ')
  return symbols.length > 8 ? `${shown} and ${symbols.length - 8} more` : shown
}

async function eachLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) await run(next)
  }))
}

function newsEvidence(results: readonly NewsResult[], now: Date, macro = false): RawEvidence[] {
  const oldest = now.getTime() - NEWS_DAYS * DAY_MS
  return results
    .map(r => ({ kind: 'news' as const, title: r.title, url: r.url, excerpt: r.content ?? '', symbols: [], macro, publishedAt: parseWhen(r.published_date, now) }))
    .filter(r => r.publishedAt === null || Date.parse(r.publishedAt) >= oldest)
}

function describePosition(p: InvestmentPosition): string {
  return [
    `${p.qty} shares, last price ${amount(p.last_price, p.currency)}, worth ${amount(p.market_value, p.currency)}`,
    p.weight_pct === null ? 'share of investments unknown' : `${p.weight_pct.toFixed(1)}% of investments`,
    p.day_change_pct === null ? 'move since the previous close unknown' : `${percent(p.day_change_pct)} since the previous close`,
    `${percent(p.unrealized_pl_pct)} against cost`,
  ].join('; ')
}

/** The same holding for the step whose searches leave the app: how much of the total, never how much money. */
function describeWeight(p: InvestmentPosition): string {
  return [
    p.weight_pct === null ? 'share of investments unknown' : `${p.weight_pct.toFixed(1)}% of investments`,
    p.day_change_pct === null ? 'move since the previous close unknown' : `${percent(p.day_change_pct)} since the previous close`,
  ].join('; ')
}

function describeInvestments(inv: InvestmentPortfolio): string {
  const ccy = inv.reporting_currency
  const money = (n: number | null) => n === null ? 'unknown' : amount(n, ccy)
  const cash = Object.entries(inv.cash_by_currency).map(([c, n]) => amount(n, c)).join(', ') || 'none'
  const coverage = coverageNote(inv.day_change_coverage_pct)
  return [
    `Total ${money(inv.total_market_value_reporting)} across ${inv.positions.length} holdings`,
    `since the previous close ${inv.total_day_change_pct === null ? 'unknown' : percent(inv.total_day_change_pct)} (${money(inv.total_day_change_reporting)})`,
    ...(coverage ? [`that move ${coverage}`] : []),
    `unrealised profit ${money(inv.total_unrealized_pl_reporting)}`,
    `cash ${cash}`,
  ].join('; ')
}

function describePlan(plan: PlanningSummary, contribution: number): string {
  const ccy = plan.base_currency
  return [
    contribution > 0 ? `New money ${amount(contribution, ccy)} a month` : 'Monthly contribution not set',
    ...plan.allocation_rows.map(r => `${r.label} ${r.actual_pct.toFixed(1)}% against a target of ${r.target_pct}%`),
    ...(plan.locked.total > 0 ? [`locked and not tradable: ${plan.locked.holdings.map(h => h.name).join(', ')} (${amount(plan.locked.total, ccy)})`] : []),
    ...(plan.liabilities.total_balance > 0 ? [`debts ${amount(plan.liabilities.total_balance, ccy)}`] : []),
  ].join('; ')
}

function describeEarnings(e: EarningsSurprise, soon: boolean, recent: boolean): string {
  const parts: string[] = []
  if (soon) {
    const q = e.next_quarter
    parts.push(`Reports on ${e.next_earnings_date}. Consensus: EPS ${q?.eps_avg ?? 'unknown'}, revenue ${q?.revenue_avg?.toLocaleString('en-US') ?? 'unknown'}${q?.analysts ? `, ${q.analysts} analysts` : ''}.`)
    if (q?.revisions) parts.push(`EPS estimates in the last 30 days: ${q.revisions.up_30d ?? '?'} raised, ${q.revisions.down_30d ?? '?'} cut.`)
  }
  if (recent && e.latest) {
    parts.push(`Reported ${e.latest.fiscal_quarter} on ${e.latest.reported_date}: EPS ${e.latest.eps_actual ?? 'unknown'} against ${e.latest.eps_estimate ?? 'unknown'} expected (${e.latest.eps_surprise_pct === null ? 'surprise unknown' : percent(e.latest.eps_surprise_pct)}). A large EPS surprise is often a one-off; check the release.`)
  }
  return parts.join(' ')
}

/** Holdings this brief is about, the ones that matter most to the total first. */
function inScope(brief: BriefRequest, positions: readonly InvestmentPosition[]): string[] {
  if (brief.trigger?.symbol) return [brief.trigger.symbol]
  const weight = (p: InvestmentPosition) => (p.weight_pct ?? 0) * (1 + Math.abs(p.day_change_pct ?? 0))
  return positions
    .filter(p => p.qty > 0 && (brief.market === null || marketOf(p.symbol) === brief.market))
    .sort((a, b) => weight(b) - weight(a))
    .map(p => p.symbol)
}

/**
 * Each holding's part of the total move: its change over the value the
 * covered holdings had at the previous close. Weights are already in one
 * currency, so any holding with one gives the rate for all in its currency,
 * one that fell to nothing included.
 */
function moversOf(inv: InvestmentPortfolio | null): Mover[] {
  const rates = new Map(inv?.total_market_value_reporting ? [[inv.reporting_currency, 100 / inv.total_market_value_reporting]] : [])
  for (const p of inv?.positions ?? []) if (p.currency && p.weight_pct !== null && p.market_value > 0) rates.set(p.currency, p.weight_pct / p.market_value)
  const moves = (inv?.positions ?? []).map((p) => {
    const rate = p.currency ? rates.get(p.currency) : undefined
    const known = rate !== undefined && p.day_change_value !== null
    return {
      symbol: p.symbol, changePct: p.day_change_pct,
      change: known ? rate * p.day_change_value! : null,
      before: known ? rate * (p.market_value - p.day_change_value!) : 0,
    }
  })
  const totalBefore = inv?.total_day_change_pct == null || moves.some(m => m.change === null) ? 0 : moves.reduce((sum, m) => sum + m.before, 0)
  return moves
    .flatMap(({ symbol, changePct, change }) => changePct ? [{ symbol, changePct, contributionPct: change === null || totalBefore <= 0 ? null : change / totalBefore * 100 }] : [])
    .sort((a, b) => Math.abs(b.contributionPct ?? 0) - Math.abs(a.contributionPct ?? 0) || Math.abs(b.changePct) - Math.abs(a.changePct))
    .slice(0, 5)
}

export function figuresOf(d: Dossier): BriefFigures {
  const inv = d.investments
  const scope = new Set(inScope(d.brief, inv?.positions ?? []))
  return {
    day: inv ? {
      changePct: inv.total_day_change_pct, change: inv.total_day_change_reporting, currency: inv.reporting_currency,
      ...(inv.day_change_coverage_pct !== null && coverageNote(inv.day_change_coverage_pct) && { coveragePct: inv.day_change_coverage_pct }),
    } : null,
    movers: d.movers.slice(0, 4).map(({ symbol, changePct }) => ({ symbol, changePct })),
    positions: Object.fromEntries([...d.positions]
      .filter(([symbol, p]) => scope.has(symbol) && p.facts.held > 0)
      .map(([symbol, p]) => [symbol, p.facts])),
  }
}

/** The story each earlier brief put in front of the owner, not everything it had read. */
function citedBefore(previous: readonly PreviousBrief[]) {
  return previous.flatMap((b) => {
    const ids = new Set(b.content?.developments.flatMap(d => d.sourceIds) ?? [])
    return b.sources.filter(s => s.kind !== 'data' && ids.has(s.id))
  })
}

/** Reads everything a brief rests on. Throws only when aborted: what could not be read is named in `gaps`. */
export async function gather(request: BriefRequest, deps: GatherDeps): Promise<Dossier> {
  const brief: BriefRequest = request.trigger?.symbol ? { ...request, trigger: { ...request.trigger, symbol: symbolKey(request.trigger.symbol) } } : request
  const { sources, history, now, signal, deadline = Infinity } = deps
  /** The answer in a box, so that a read answering null differs from one that failed. Null: failed or too late. */
  const attempt = async <T>(work: () => Promise<T>, ms: number): Promise<{ value: T } | null> => {
    signal?.throwIfAborted()
    const left = Math.min(ms, deadline - Date.now())
    if (left <= 0) return null
    return untilAborted(within<{ value: T } | null>(Promise.resolve().then(work).then(value => ({ value })), left, null), signal)
  }
  const gaps: string[] = [...(brief.knownGaps ?? [])]
  const read = async <T>(work: () => Promise<T>, ms: number, gap: string): Promise<T | null> => {
    const answer = await attempt(work, ms)
    if (!answer) gaps.push(gap)
    return answer ? answer.value : null
  }

  const [investmentsRead, netWorthRead, settings, memories, previous, openCalls, scorecard] = await Promise.all([
    read(sources.investments, ACCOUNTS_MS, 'The moomoo account could not be read, so holdings, prices and today\'s move are missing.'),
    read(sources.netWorth, ACCOUNTS_MS, 'Net worth could not be read.'),
    read(sources.planSettings, DATABASE_MS, 'The financial plan and the list of locked holdings could not be read, so no holding is treated as tradable in this brief.'),
    read(sources.memories, DATABASE_MS, 'Your saved facts could not be read, so this brief may raise something you have already settled.'),
    read(() => history.previousBriefs(PREVIOUS_BRIEFS), DATABASE_MS, 'Earlier briefs could not be read, so some items may repeat.'),
    read(history.openCalls, DATABASE_MS, 'Earlier open calls could not be read.'),
    read(history.scorecard, DATABASE_MS, 'The track record could not be read.'),
  ])

  const investments = !investmentsRead || investmentsRead.status === 'unavailable' ? null : {
    ...investmentsRead, positions: investmentsRead.positions.map(p => ({ ...p, symbol: symbolKey(p.symbol) })),
  }
  if (investmentsRead && !investments) gaps.push('The moomoo account could not be read, so holdings, prices and today\'s move are missing.')
  const netWorth = netWorthRead?.ghostfolio_status === 'ok' ? netWorthRead : null
  if (netWorthRead && !netWorth) {
    gaps.push(netWorthRead.ghostfolio_status === 'not_configured' ? 'Net worth is missing because Ghostfolio is not set up.' : 'Net worth could not be read from Ghostfolio.')
  }
  if (investments) {
    const unread = investments.unread_accounts.length
    // An unread account's size is unknown, so nothing can say how much of the total this move covers.
    if (unread) {
      investments.total_day_change_pct = null
      investments.total_day_change_reporting = null
    }
    if (unread > 0) gaps.push(`${unread} moomoo account${unread === 1 ? '' : 's'} could not be read, so the holdings there are missing.`)
    if (investments.day_change_missing_symbols.length > 0) gaps.push(`No previous close for ${nameList(investments.day_change_missing_symbols)}, so the move since then is unknown.`)
    if (investments.positions.length > 0 && investments.total_market_value_reporting === null) gaps.push('An exchange rate could not be read, so the investments total is unknown.')
  }

  const book = new EvidenceBook({ store: deps.evidence, now, cited: citedBefore(previous ?? []) })
  if (netWorth?.positions_unavailable) gaps.push('Ghostfolio\'s holdings could not be read, so your allocation against its targets is missing.')
  const plan = netWorth && settings && !netWorth.positions_unavailable ? buildPlanningSummary(netWorth, settings) : null
  const quotes = new Map<string, Quote>()
  const positions = new Map<string, PositionEvidence>()
  if (investments) {
    const start = isoDay(new Date(now.getTime() - 90 * DAY_MS))
    const end = isoDay(now)
    // Both lists come from the portfolio's REAL, non-IPO filter.
    const accounts = [...new Set([...investments.accounts, ...investments.unread_accounts])]
    const lots = new Map<string, number>()
    const missingLots: string[] = []
    const [historyReads] = await Promise.all([
      Promise.all(accounts.map(acc_id => attempt(() => sources.fills({ acc_id, trd_env: 'REAL', start, end }), ACCOUNTS_MS))),
      eachLimited(investments.positions, PARALLEL_READS, async ({ symbol }) => {
        const lot = boardLot(symbol) ?? (await attempt(() => sources.lotSize(symbol), ACCOUNTS_MS))?.value
        if (lot && lot > 0 && Number.isSafeInteger(lot)) lots.set(symbol, lot)
        else missingLots.push(symbol)
      }),
    ])
    const complete = accounts.length > 0 && historyReads.every(r => Array.isArray(r?.value))
    if (!complete) gaps.push('Recent trade history could not be read for every account, so a call may repeat a sale.')
    if (missingLots.length) gaps.push(`The lot size could not be read for ${nameList(missingLots)}, so a trim cannot be sized.`)
    const { daily, incomplete } = tradesBySymbol(historyReads.flatMap(r => Array.isArray(r?.value) ? r.value : []), start, end)
    book.addData({ id: 'data-investments', title: 'Your investments (moomoo)', url: '/portfolio', excerpt: describeInvestments(investments), withoutAmounts: null, symbols: [] })
    for (const p of investments.positions) {
      if (p.last_price > 0) quotes.set(p.symbol, { price: p.last_price, previousClose: p.prev_close, currency: p.currency, changePct: p.day_change_pct })
      const unreadable = incomplete.has(p.symbol)
      if (unreadable) gaps.push(`Trade history for ${ticker(p.symbol)} includes an unreadable quantity, so a call may repeat a sale.`)
      const position = describeTrades(p.qty, lots.get(p.symbol) ?? null, daily.get(p.symbol) ?? [], complete && !unreadable)
      positions.set(p.symbol, position)
      book.addData({ id: `data-position-${p.symbol}`, title: `${ticker(p.symbol)} position and price`, url: `/research/${p.symbol}`, excerpt: `${describePosition(p)}; ${position.text}`, withoutAmounts: describeWeight(p), symbols: [p.symbol] })
    }
  }
  if (netWorth) {
    const total = netWorth.net_worth_total
    book.addData({
      id: 'data-networth', title: 'Your net worth (Ghostfolio)', url: '/portfolio', symbols: [], withoutAmounts: null,
      excerpt: `Total ${total === null ? 'unknown' : amount(total, netWorth.net_worth_currency)}, cash ${netWorth.cash_total === null ? 'unknown' : amount(netWorth.cash_total, netWorth.net_worth_currency)}. This already includes the moomoo investments.`,
    })
  }
  if (plan && settings) {
    book.addData({ id: 'data-plan', title: 'Your financial plan', url: '/portfolio', excerpt: describePlan(plan, settings.monthly_contribution), withoutAmounts: null, symbols: [] })
  }

  const names = new Map((netWorth?.positions ?? []).map(p => [symbolKey(p.symbol), p.name]))
  let ideas: Dossier['ideas']
  if (brief.kind === 'morning') {
    const held = portfolioExclusions(investments, netWorth)
    const [screen, recent, watched] = await Promise.all([
      attempt(sources.ideaScreen, DATABASE_MS),
      attempt(() => sources.ideaExclusions(now), DATABASE_MS),
      read(sources.watchlist, ACCOUNTS_MS, 'The watchlist could not be read.'),
    ])
    const list = screen?.value
    const age = list ? +now - +list.at : Infinity
    const fresh = list && age >= 0 && age <= 4 * DAY_MS
    const readable = fresh && recent && held && settings
    const excluded = [...(held ?? []), ...(recent?.value ?? []), ...(settings?.locked_symbols ?? [])]
    const watch = new Set(watched?.map(symbolKey))
    const candidates = new Map<string, Candidate>()
    const register = (candidate: Candidate, at = now) => {
      const { symbol, name, facts } = candidate
      candidates.set(symbol, candidate)
      names.set(symbol, name)
      if (!quotes.has(symbol)) quotes.set(symbol, { price: facts.regularMarketPrice, currency: facts.currency, previousClose: null, changePct: null })
      const excerpt = describeIdea(candidate, at)
      return book.addData({
        id: `data-valuation-${symbol}`, title: `${name} valuation and quality (Yahoo Finance)`,
        url: `/research/${symbol}`, excerpt, withoutAmounts: excerpt, symbols: [symbol],
      }).id
    }
    if (readable) {
      for (const row of list.candidates) {
        const candidate = readCandidate(row, now)
        if (candidate && !excludedIssuer(candidate.symbol, excluded)) register(candidate, list.at)
      }
    }
    else if (!fresh) gaps.push('The screen for new ideas could not be read or was out of date.')
    else if (!recent) gaps.push('Recent recommendations, debates or rejected orders could not be checked for new ideas.')
    else if (netWorth?.moomoo_status === 'partial' || netWorth?.moomoo_status === 'failing') gaps.push('New ideas could not be checked against every account.')
    const screened = readable ? candidates.size : null
    ideas = {
      candidates, register,
      lookup: async symbol => readable && !excludedIssuer(symbol, excluded) ? sources.lookupIdea(symbol, now) : null,
      summary: calls => ({
        screened,
        shown: calls.flatMap(({ action, symbol }) => {
          const candidate = candidates.get(symbol)
          return action === 'buy' && candidate ? [{ symbol, name: candidate.name, watched: watch.has(symbol) }] : []
        }),
      }),
    }
  }

  const upcoming: Dossier['upcoming'] = []
  const scope = inScope(brief, investments?.positions ?? [])
  const searched = scope.slice(0, MAX_HOLDINGS_SEARCHED)
  // Nothing was looked up for a list nobody could read; silence would pass for a quiet day.
  if (!investments && !brief.trigger?.symbol) gaps.push('News, filings, earnings and valuation were not checked for your holdings either, so something may have happened that this brief does not mention.')
  if (searched.length < scope.length) gaps.push(`News, filings, earnings and valuation were checked for ${searched.length} of ${scope.length} holdings, the ones that weigh most today.`)
  const movedMost = searched
    .filter(s => Math.abs(quotes.get(s)?.changePct ?? 0) >= FOCUS_MOVE_PCT)
    .slice(0, MAX_FOCUS)
  const focus = new Set(brief.trigger?.symbol ? [brief.trigger.symbol] : movedMost)
  const markets = [...new Set(brief.market ? [brief.market] : searched.map(marketOf).filter(m => m !== null))]
  if (markets.length === 0) markets.push('US')

  const failed = { news: [] as string[], angles: [] as string[], filings: [] as string[], texts: [] as string[], earnings: [] as string[], fundamentals: [] as string[], debates: [] as string[] }
  let textsLeft = MAX_FILING_TEXTS
  const stopStartingAt = Math.min(Date.now() + HOLDINGS_BUDGET_MS, deadline)
  const metrics = new Map<string, { figures: FinancialMetrics; cashflow: TtmCashflow | null }>()
  const reports = new Map<string, EarningsSurprise>()

  const areas: NewsArea[] = []
  if (isWeekendBrief(brief)) {
    if (localCountry(brief.timezone)) areas.push('local')
    areas.push('global')
  }
  const readHeadlines = async (area: NewsArea) => {
    const got = await attempt(() => sources.headlines(area, brief.timezone, now, NEWS_PER_AREA * 2), NEWS_MS)
    if (!got || got.value.failed) {
      gaps.push(area === 'local' ? 'Local news could not be read.' : 'Global news could not be read.')
      return
    }
    const items = newsEvidence(got.value.results, now)
      .filter(i => i.publishedAt && Date.parse(i.publishedAt) >= +now - 2 * DAY_MS && Date.parse(i.publishedAt) <= +now)
      .map(i => ({ ...i, area }))
    await book.add(items, NEWS_PER_AREA)
  }

  const readNews = async (symbol: string) => {
    const companyName = names.get(symbol)
    const got = await attempt(() => sources.news({ symbol, ...(companyName ? { companyName } : {}), angles: focus.has(symbol) }), NEWS_MS)
    if (!got || got.value.failed?.includes('ticker')) failed.news.push(symbol)
    if (!got) return
    if (got.value.failed?.includes('contextual')) failed.angles.push(symbol)
    const tickerNews = newsEvidence(got.value.ticker, now)
    for (const item of tickerNews) if (mentionsSymbol(`${item.title} ${item.excerpt}`, symbol, names)) item.symbols = [symbol]
    await book.add(tickerNews, focus.has(symbol) ? NEWS_PER_FOCUS : NEWS_PER_HOLDING)
    await book.add(newsEvidence(got.value.contextual, now))
  }

  const triggerSourceIds: string[] = []
  const readFilings = async (symbol: string) => {
    const got = await attempt(() => sources.filings(symbol, isoDay(new Date(now.getTime() - FILING_DAYS * DAY_MS))), FILINGS_MS)
    if (!got) failed.filings.push(symbol)
    // The event poll can see an accession before the cached filing list does.
    const triggered = new Map(brief.trigger?.filings?.map(f => [f.accession, f]))
    const filings = new Map(triggered)
    for (const f of got?.value ?? []) filings.set(f.accession, f)
    for (const f of filings.values()) {
      let excerpt = 'Not read yet. Open it with read_filing before relying on it.'
      let wasRead = false
      if (/^[86]-K/.test(f.form) && textsLeft > 0) {
        textsLeft -= 1
        const text = Date.now() < stopStartingAt ? await attempt(() => sources.filingText(f), FILINGS_MS) : null
        if (text) {
          excerpt = text.value
          wasRead = true
        }
        else failed.texts.push(symbol)
      }
      const [item] = await book.add([{
        kind: 'filing', title: `${ticker(symbol)} ${f.form}${f.items.length ? ` (items ${f.items.join(', ')})` : ''}, filed ${f.filingDate}`,
        url: f.url, excerpt, read: wasRead, symbols: [symbol], publisher: 'SEC', publishedAt: f.filingDate, form: f.form,
      }])
      if (item && triggered.has(f.accession)) triggerSourceIds.push(item.id)
    }
  }

  const readEarnings = async (symbol: string) => {
    const got = await attempt(() => sources.earnings(symbol), EARNINGS_MS)
    if (!got) failed.earnings.push(symbol)
    const e = got?.value
    if (!e) return
    reports.set(symbol, e)
    const soon = e.next_earnings_date !== null && Date.parse(e.next_earnings_date) - now.getTime() <= EARNINGS_SOON_DAYS * DAY_MS
    const recent = e.latest?.days_since_report != null && e.latest.days_since_report <= EARNINGS_RECENT_DAYS
    if (soon) upcoming.push({ symbol, date: e.next_earnings_date! })
    if (soon || recent) {
      const excerpt = describeEarnings(e, soon, recent)
      book.addData({ id: `data-earnings-${symbol}`, title: `${ticker(symbol)} earnings against expectations (Yahoo)`, url: `/research/${symbol}`, excerpt, withoutAmounts: excerpt, symbols: [symbol] })
    }
  }

  const readFundamentals = async (symbol: string) => {
    const until = Math.min(stopStartingAt, Date.now() + FUNDAMENTALS_MS)
    const got = await attempt(() => sources.fundamentals(symbol), until - Date.now())
    if (!got?.value.symbol || symbolKey(got.value.symbol) !== symbol || !['EQUITY', 'ETF', 'MUTUALFUND'].includes(got.value.quote_type ?? '')) {
      failed.fundamentals.push(symbol)
      return
    }
    const cashflow = got.value.quote_type === 'EQUITY' ? await attempt(() => sources.ttmCashflow(symbol), until - Date.now()) : null
    metrics.set(symbol, { figures: got.value, cashflow: cashflow?.value ?? null })
  }

  const readDebate = async (symbol: string) => {
    const got = await attempt(() => sources.debate(symbol), DATABASE_MS)
    if (!got) failed.debates.push(symbol)
    if (!got?.value) return
    const excerpt = describeDebate(got.value, now)
    book.addData({
      id: `data-debate-${symbol}`, title: `The app's latest research debate on ${ticker(symbol)}`, url: `/research/${encodeURIComponent(symbol)}?run=${encodeURIComponent(got.value.runId)}`,
      excerpt, withoutAmounts: excerpt, symbols: [symbol],
    })
  }

  await Promise.all([
    ...areas.map(readHeadlines),
    eachLimited(searched, PARALLEL_READS, readDebate),
    eachLimited(markets, PARALLEL_READS, async (market) => {
      const got = await attempt(() => sources.macroNews(market), NEWS_MS)
      if (!got || got.value.failed) gaps.push(`Market news for ${market} could not be read.`)
      else if (got.value.partial) gaps.push(`Market news for ${market} could only be partly read.`)
      if (got) await book.add(newsEvidence(got.value.results, now, true), NEWS_PER_FOCUS)
    }),
    read(() => sources.fedReleases(new Date(now.getTime() - FED_DAYS * DAY_MS)), FILINGS_MS, 'Federal Reserve releases could not be read.').then(async (releases) => {
      if (releases?.some(r => r.text === null)) gaps.push('The text of a Federal Reserve release could not be read; only its title is known.')
      await book.add((releases ?? []).map(r => ({ kind: 'filing', title: r.title, url: r.url, excerpt: r.text ?? 'Only the title could be read.', read: r.text !== null, macro: true, symbols: [], publisher: 'Federal Reserve', publishedAt: r.publishedAt })))
    }),
    eachLimited(
      ([[readFundamentals, failed.fundamentals], [readNews, failed.news], [readFilings, failed.filings], [readEarnings, failed.earnings]] as const)
        .flatMap(([job, missed]) => searched.map(symbol => ({ job, missed, symbol }))),
      PARALLEL_READS,
      async ({ job, missed, symbol }) => {
        if (Date.now() < stopStartingAt || (job === readFilings && brief.trigger?.filings?.length)) await job(symbol)
        else missed.push(symbol)
      },
    ),
  ])

  for (const [symbol, { figures, cashflow }] of metrics) {
    const excerpt = describeValuation(figures, quotes.get(symbol), reports.get(symbol), cashflow)
    if (!excerpt) {
      failed.fundamentals.push(symbol)
      continue
    }
    const provider = cashflow?.source.startsWith('SEC') ? 'Yahoo and SEC' : 'Yahoo'
    book.addData({
      id: `data-valuation-${symbol}`, title: `${ticker(symbol)} valuation, growth and quality (${provider})`,
      url: `/research/${symbol}`, excerpt, withoutAmounts: excerpt, symbols: [symbol],
    })
  }

  if (failed.news.length) gaps.push(`News could not be read for ${nameList(failed.news)}.`)
  if (failed.angles.length) gaps.push(`Sector and peer news could not be read for ${nameList(failed.angles)}.`)
  if (failed.filings.length) gaps.push(`Company filings could not be read for ${nameList(failed.filings)}.`)
  if (failed.texts.length) gaps.push(`The text of a new filing could not be read for ${nameList([...new Set(failed.texts)])}.`)
  if (failed.earnings.length) gaps.push(`Earnings dates and results could not be read for ${nameList(failed.earnings)}.`)
  if (failed.fundamentals.length) gaps.push(`Valuation and quality figures could not be read for ${nameList(failed.fundamentals)}.`)
  if (failed.debates.length) gaps.push(`The latest research debate could not be read for ${nameList(failed.debates)}.`)
  if (searched.some(s => marketOf(s) !== 'US')) gaps.push('Company filings are checked for US-listed holdings only.')
  if (book.noveltyUnknown) gaps.push('The record of earlier stories could not be read, so old news may be shown as new.')

  return {
    brief, now, investments, netWorth, plan,
    monthlyContribution: settings && settings.monthly_contribution > 0 ? settings.monthly_contribution : null,
    lockedSymbols: settings ? settings.locked_symbols.map(symbolKey) : null,
    positions, movers: moversOf(investments),
    upcoming: upcoming.sort((a, b) => a.date.localeCompare(b.date)),
    memories: memories ?? [],
    previous: previous ?? [],
    openCalls: (openCalls ?? []).map(c => ({ ...c, symbol: symbolKey(c.symbol) })),
    scorecard,
    quotes, names, book, triggerSourceIds, gaps, ideas,
    mentions: new Set(brief.trigger?.symbol ? [brief.trigger.symbol] : []),
  }
}

const FILING_EXCERPT_CHARS = 5_000

/** The reads a running server makes. */
export function liveSources(): GatherSources {
  let debates: Promise<Map<string, string>> | undefined
  return {
    ideaScreen: async () => {
      const [{ getDb }, { appSettings, ideaCandidates }, { eq, desc }, { z }] = await Promise.all([
        import('../../../db/client'), import('../../../db/schema'), import('drizzle-orm'), import('zod'),
      ])
      const db = getDb()
      const [last] = await db.select().from(appSettings).where(eq(appSettings.key, SCREEN_KEY))
      if (!last) return null
      const completed = z.object({ at: z.string().datetime(), count: z.number().int().min(0).max(15) }).safeParse(last.value)
      if (!completed.success) return null
      const { at, count } = completed.data
      const rows = await db.select().from(ideaCandidates).where(eq(ideaCandidates.screenedOn, at.slice(0, 10))).orderBy(desc(ideaCandidates.score))
      const candidates = rows.flatMap(row => readCandidate(row, new Date(at)) ?? [])
      return count === candidates.length ? { at: new Date(at), candidates } : null
    },
    ideaExclusions: async (now) => {
      const [{ getDb }, { briefs, agentRuns, agentDecisions, orderProposals }, { and, eq, gte, sql }] = await Promise.all([
        import('../../../db/client'), import('../../../db/schema'), import('drizzle-orm'),
      ])
      const db = getDb()
      const since = (days: number) => new Date(+now - days * DAY_MS)
      const [published, debates, orders] = await Promise.all([
        // Repeated recommendations do not open another advice_calls row.
        db.select({ calls: sql<BriefContent['calls']>`${briefs.content} -> 'calls'` }).from(briefs)
          .where(and(eq(briefs.status, 'complete'), gte(briefs.finishedAt, since(30)))),
        db.select({ symbol: agentRuns.symbol, rating: agentDecisions.rating }).from(agentRuns)
          .leftJoin(agentDecisions, eq(agentRuns.id, agentDecisions.runId))
          .where(and(eq(agentRuns.status, 'complete'), gte(agentRuns.finishedAt, since(60)))),
        db.select({ symbol: orderProposals.symbol }).from(orderProposals)
          .where(and(eq(orderProposals.status, 'rejected'), gte(orderProposals.decidedAt, since(180)))),
      ])
      return recentExclusions(published.flatMap(b => b.calls ?? []), debates, orders)
    },
    watchlist: async () => (await (await import('../../llm/http')).getApiClient().listWatchlist({ group: 'All' })).map(w => w.code),
    lookupIdea: async (symbol, now) => {
      const [{ yahooClient, getScreenDetails }, { brokerPrice }] = await Promise.all([import('../yahoo'), import('./orders')])
      const quote = await yahooClient.quote(toYahooSymbol(symbol))
      if (!quote || symbolKey(quote.symbol) !== symbol || !quote.regularMarketTime || !quote.regularMarketPrice) return null
      const at = quote.regularMarketTime
      const received = new Date()
      const price = brokerPrice(symbol, {
        quoteTime: at.toISOString(), lastPrice: quote.regularMarketPrice, prevClosePrice: quote.regularMarketPreviousClose ?? null,
      }, received)
      if (price === null) {
        // On holidays and early closes, confirm the last session against the US index.
        if (quote.marketState !== 'CLOSED' || at > received || +received - +at > 4 * DAY_MS) return null
        const index = await yahooClient.quote('^GSPC')
        if (index?.symbol !== '^GSPC' || !index.regularMarketTime || Math.abs(+at - +index.regularMarketTime) > 10 * 60_000) return null
      }
      return candidateFor(quote, await getScreenDetails(symbol), now)
    },
    investments: async () => (await import('../investment-portfolio')).getInvestmentPortfolio(),
    fills: async args => (await import('../../llm/http')).getApiClient().listHistoryFills(args),
    lotSize: async (code) => {
      const snap: BrokerSnapshot = await (await import('../../llm/http')).getApiClient().getSnapshot({ code })
      return snap.lotSize ?? null
    },
    netWorth: async () => (await import('../portfolio-cache')).getFullPortfolioCached({ force: true }),
    planSettings: async () => (await import('../planning-settings')).getPlanningSettings(),
    memories: async () => {
      const [{ listMemories }, { getOwnerId }] = await Promise.all([import('../chat-memory'), import('../../db/repo')])
      return (await listMemories(await getOwnerId())).map(m => m.content)
    },
    news: async ({ symbol, ...rest }) => (await import('../contextual-news')).getContextualNews({ symbol: ticker(symbol), maxResults: NEWS_RESULTS, forBrief: true, ...rest }),
    headlines: getHeadlines,
    macroNews: async market => (await import('../contextual-news')).getMacroNews(market, NEWS_RESULTS),
    filings: async (symbol, since) => (await import('../sec-edgar')).getRecentFilings(symbol, since),
    filingText: async filing => (await import('../sec-edgar')).getFilingText(filing, FILING_EXCERPT_CHARS),
    earnings: async (symbol) => {
      const { getEarningsSurprise } = await import('../earnings-surprise')
      return getEarningsSurprise(symbol).catch((err: unknown) => {
        // Yahoo's answer for an ETF or fund: it has no earnings to report.
        if (err instanceof Error && /no fundamentals data/i.test(err.message)) return null
        throw err
      })
    },
    fundamentals: async symbol => (await import('../yahoo')).getFinancialMetrics(symbol),
    ttmCashflow: async symbol => (await import('../cashflow-series')).getTtmCashflow(symbol),
    debate: async (symbol) => {
      const [{ latestRunIds }, { getRunVerdict }, { getOwnerId }, { getDb }] = await Promise.all([
        import('./checks'), import('../agents/runs-query'), import('../../db/repo'), import('../../../db/client'),
      ])
      const owner = await getOwnerId()
      debates ??= latestRunIds(getDb(), owner)
      const runId = (await debates).get(symbolKey(symbol))
      if (!runId) return null
      const verdict = await getRunVerdict(owner, runId)
      if (!verdict?.rating || !verdict.finishedAt) return null
      return {
        runId, rating: verdict.rating, cappedFrom: verdict.rating_cap?.original_rating ?? null, finishedAt: verdict.finishedAt,
        ownerVerdict: verdict.owner_verdict,
      }
    },
    fedReleases: async since => (await import('../fed-releases')).getFedReleases(since),
  }
}
