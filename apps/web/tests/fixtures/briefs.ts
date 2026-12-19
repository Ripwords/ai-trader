import { candidateFor } from '../../server/lib/briefs/ideas'
import type { BriefAnswer } from '../../types/briefs'
import type { EvidenceRecord, EvidenceStore } from '../../server/lib/briefs/evidence'
import type { BriefHistory, BriefRequest, GatherSources } from '../../server/lib/briefs/gather'
import type { EarningsSurprise } from '../../server/lib/earnings-surprise'
import type { FullPortfolio, FullPortfolioPosition } from '../../server/lib/holdings'
import type { InvestmentPortfolio, InvestmentPosition } from '../../server/lib/investment-portfolio'
import { DEFAULT_PLANNING_SETTINGS } from '../../server/lib/planning'
import type { FinancialMetrics } from '../../server/lib/yahoo'

export const NOW = new Date('2026-12-18T23:30:00.000Z')

export const MORNING: BriefRequest = { kind: 'morning', market: null, localDate: '2026-12-19', timezone: 'Asia/Kuala_Lumpur', trigger: null }

const MYR_PER: Record<string, number> = { USD: 4, HKD: 0.5, MYR: 1 }

/** Ten shares bought at 80 and worth 100, unmoved today. Every figure not given follows from the ones that are. */
export function position(symbol: string, over: Partial<InvestmentPosition> = {}): InvestmentPosition {
  const qty = over.qty ?? 10
  const value = over.market_value ?? qty * (over.last_price ?? 100)
  const last = over.last_price ?? value / qty
  const before = over.prev_close !== undefined ? over.prev_close
    : over.day_change_value != null ? (value - over.day_change_value) / qty
      : over.day_change_pct === null ? null : last / (1 + (over.day_change_pct ?? 0) / 100)
  const change = before === null ? null : value - before * qty
  const cost = over.cost_price ?? 80
  return {
    symbol, qty, currency: 'USD', last_price: last, prev_close: before, market_value: value,
    day_change_value: change, day_change_pct: change === null || !before ? null : change / (before * qty) * 100,
    cost_price: cost, cost_basis: cost * qty, unrealized_pl: value - cost * qty, unrealized_pl_pct: (value / (cost * qty) - 1) * 100,
    weight_pct: null, ...over,
  }
}

/** Totals and weights add up from the positions, unless the test says there was no exchange rate. */
export function investments(positions: InvestmentPosition[], over: Partial<InvestmentPortfolio> = {}): InvestmentPortfolio {
  const inMyr = (of: (p: InvestmentPosition) => number | null) => positions.reduce((sum, p) => sum + (of(p) ?? 0) * (MYR_PER[p.currency ?? ''] ?? 1), 0)
  const total = inMyr(p => p.market_value)
  const change = inMyr(p => p.day_change_value)
  const weighed = over.total_market_value_reporting === null ? positions : positions.map(p => ({
    ...p, weight_pct: p.weight_pct ?? p.market_value * (MYR_PER[p.currency ?? ''] ?? 1) / (total || 1) * 100,
  }))
  return {
    source: 'moomoo_live', status: positions.length ? 'ok' : 'no_positions', as_of: NOW.toISOString(),
    accounts: ['1'], unread_accounts: [], reporting_currency: 'MYR', positions: weighed, by_currency: [],
    total_market_value_reporting: total, total_day_change_reporting: change, total_day_change_pct: total ? change / (total - change) * 100 : null,
    day_change_coverage_pct: 100, day_change_missing_symbols: [], total_unrealized_pl_reporting: inMyr(p => p.unrealized_pl),
    total_cost_basis_reporting: inMyr(p => p.cost_basis), cash_by_currency: { USD: 250 }, caveats: [], ...over,
  }
}

/** `market_value` is in the tracker's base currency, MYR. The default is ten shares at 100 USD. */
export function tracked(symbol: string, over: Partial<FullPortfolioPosition> = {}): FullPortfolioPosition {
  return {
    symbol, name: symbol, quantity: 10, market_price: 100, market_value: 4000, investment: 3200, allocation_pct: 10,
    pnl_pct: 25, asset_class: 'EQUITY', data_source: 'YAHOO', sectors: [], currency: 'USD', ...over,
  }
}

export function netWorth(positions: FullPortfolioPosition[] = [], over: Partial<FullPortfolio> = {}): FullPortfolio {
  const value = positions.reduce((sum, p) => sum + p.market_value, 0)
  const cash = over.cash_total ?? 1_000
  return {
    net_worth_total: cash + value, net_worth_currency: 'MYR', cash_total: cash, positions_value: value, total_pnl_pct: 12,
    accounts: [], positions, moomoo_paper: [], moomoo_live: [], moomoo_live_cash: {},
    ghostfolio_status: 'ok', moomoo_status: 'ok', fetched_at: NOW.toISOString(), ...over,
  }
}

export function earnings(symbol: string, over: Partial<EarningsSurprise> = {}): EarningsSurprise {
  return { symbol, source: 'Yahoo', quarters: [], latest: null, next_quarter: null, current_year: null, next_earnings_date: null, notes: [], ...over }
}

/** A sound company at a fair price. */
export function fundamentals(symbol: string, over: Partial<FinancialMetrics> = {}): FinancialMetrics {
  return {
    symbol, market_cap: 1e12, pe_ratio: 27, forward_pe: 23, pb_ratio: 8, ps_ratio: 6, eps: 3.7, dividend_yield: null,
    return_on_equity: 0.3, return_on_assets: 0.12, profit_margin: 0.22, operating_margin: 0.28, revenue_growth: 0.12, earnings_growth: 0.14,
    debt_to_equity: 40, current_ratio: 1.5, free_cash_flow: 3.5e10, beta: 1.1, shares_outstanding: 1e10,
    currency: 'USD', financial_currency: 'USD', industry: 'Software', quote_type: 'EQUITY', fifty_two_week_low: 70, fifty_two_week_high: 120, ...over,
  }
}

/** Two US holdings and a locked pension, nothing published, every read working. The net worth holds the same two shares. */
export function quietSources(over: Partial<GatherSources> = {}): GatherSources {
  return {
    investments: async () => investments([position('US.NVDA'), position('US.AMZN')]),
    fills: async () => [],
    lotSize: async () => 100,
    netWorth: async () => netWorth([tracked('NVDA', { name: 'NVIDIA Corporation' }), tracked('AMZN', { name: 'Amazon.com, Inc.' }), tracked('GF_KWSP', { name: 'KWSP pension', currency: 'MYR', market_value: 91_000, investment: 80_000 })]),
    planSettings: async () => ({ ...DEFAULT_PLANNING_SETTINGS, monthly_contribution: 2000 }),
    memories: async () => [],
    news: async () => ({ ticker: [], macro: [], contextual: [] }),
    headlines: async () => ({ results: [], failed: false }),
    macroNews: async () => ({ results: [], failed: false }),
    filings: async () => [],
    filingText: async () => '',
    earnings: async symbol => earnings(symbol),
    fundamentals: async symbol => fundamentals(symbol),
    ttmCashflow: async () => null,
    debate: async () => null,
    fedReleases: async () => [],
    ideaScreen: async () => ({ at: NOW, candidates: [] }),
    ideaExclusions: async () => [],
    watchlist: async () => [],
    lookupIdea: async () => null,
    ...over,
  }
}

export function emptyHistory(over: Partial<BriefHistory> = {}): BriefHistory {
  return { previousBriefs: async () => [], openCalls: async () => [], scorecard: async () => null, ...over }
}

/** Behaves like the evidence table: the first sighting of a fingerprint sticks. */
export function memoryEvidenceStore(): EvidenceStore & { rows: Map<string, EvidenceRecord & { firstSeenAt: Date; lastSeenAt: Date }> } {
  const rows = new Map<string, EvidenceRecord & { firstSeenAt: Date; lastSeenAt: Date }>()
  return {
    rows,
    async touch(items, seenAt) {
      for (const item of items) {
        const had = rows.get(item.fingerprint)
        rows.set(item.fingerprint, { ...item, firstSeenAt: had?.firstSeenAt ?? seenAt, lastSeenAt: seenAt })
      }
      return new Map(items.map(i => [i.fingerprint, rows.get(i.fingerprint)!.firstSeenAt]))
    },
  }
}

export function content(over: Partial<BriefAnswer> = {}): BriefAnswer {
  return {
    headline: 'A quiet session', summary: 'Nothing material changed.', developments: [], calls: [], watch: [], gaps: [],
    options: [
      { symbol: null, text: 'Keep cash near its 10% target.', sourceIds: [] },
      { symbol: null, text: 'Direct new money to bonds until they reach 5%.', sourceIds: [] },
    ],
    ...over,
  }
}

export const ideaQuote = (symbol: string) => ({
  symbol, longName: symbol + ' Inc.', currency: 'USD', quoteType: 'EQUITY', exchange: 'NMS',
  marketCap: 5e9, regularMarketPrice: 5, averageDailyVolume3Month: 4e6, epsTrailingTwelveMonths: 0.3,
  firstTradeDateMilliseconds: Date.parse('2024-12-18'), forwardPE: 15,
})

export const ideaDetails = () => ({
  sector: 'Technology', freeCashFlow: 250e6, financialCurrency: 'USD', industry: 'Software', country: 'United States',
  returnOnAssets: 0.1, operatingMargin: 0.2, revenueGrowth: 0.12, debtToEquity: 40, current: 1, d30: 0.98, d90: 0.95,
})

export function idea(symbol: string, details: Partial<ReturnType<typeof ideaDetails>> = {}, quote: Partial<ReturnType<typeof ideaQuote>> = {}, score = 72.5) {
  return { ...candidateFor({ ...ideaQuote(symbol), ...quote }, { ...ideaDetails(), ...details }, NOW)!, score }
}
