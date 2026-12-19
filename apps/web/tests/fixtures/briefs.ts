import type { BriefContent } from '../../types/briefs'
import type { EvidenceRecord, EvidenceStore } from '../../server/lib/briefs/evidence'
import type { BriefHistory, BriefRequest, GatherSources } from '../../server/lib/briefs/gather'
import type { EarningsSurprise } from '../../server/lib/earnings-surprise'
import type { FullPortfolio, FullPortfolioPosition } from '../../server/lib/holdings'
import type { InvestmentPortfolio, InvestmentPosition } from '../../server/lib/investment-portfolio'
import { DEFAULT_PLANNING_SETTINGS } from '../../server/lib/planning'

export const NOW = new Date('2026-12-18T23:30:00.000Z')

export const MORNING: BriefRequest = { kind: 'morning', market: null, localDate: '2026-12-19', timezone: 'Asia/Kuala_Lumpur', trigger: null }

export function position(symbol: string, over: Partial<InvestmentPosition> = {}): InvestmentPosition {
  return {
    symbol, qty: 10, currency: 'USD', last_price: 100, prev_close: 100, market_value: 1000,
    day_change_value: 0, day_change_pct: 0, cost_price: 80, cost_basis: 800,
    unrealized_pl: 200, unrealized_pl_pct: 25, weight_pct: 50, ...over,
  }
}

export function investments(positions: InvestmentPosition[], over: Partial<InvestmentPortfolio> = {}): InvestmentPortfolio {
  return {
    source: 'moomoo_live', status: positions.length ? 'ok' : 'no_positions', as_of: NOW.toISOString(),
    accounts: ['1'], unread_accounts: [], reporting_currency: 'MYR', positions, by_currency: [],
    total_market_value_reporting: 8000, total_day_change_reporting: -80, total_day_change_pct: -1,
    day_change_coverage_pct: 100, day_change_missing_symbols: [], total_unrealized_pl_reporting: 1600,
    total_cost_basis_reporting: 6400, cash_by_currency: { USD: 500 }, caveats: [], ...over,
  }
}

export function tracked(symbol: string, over: Partial<FullPortfolioPosition> = {}): FullPortfolioPosition {
  return {
    symbol, name: symbol, quantity: 10, market_price: 100, market_value: 1000, investment: 800, allocation_pct: 10,
    pnl_pct: 25, asset_class: 'EQUITY', data_source: 'YAHOO', sectors: [], currency: 'USD', ...over,
  }
}

export function netWorth(positions: FullPortfolioPosition[] = [], over: Partial<FullPortfolio> = {}): FullPortfolio {
  return {
    net_worth_total: 100_000, net_worth_currency: 'MYR', cash_total: 10_000, positions_value: 90_000, total_pnl_pct: 12,
    accounts: [], positions, moomoo_paper: [], moomoo_live: [], moomoo_live_cash: {},
    ghostfolio_status: 'ok', moomoo_status: 'ok', fetched_at: NOW.toISOString(), ...over,
  }
}

export function earnings(symbol: string, over: Partial<EarningsSurprise> = {}): EarningsSurprise {
  return { symbol, source: 'Yahoo', quarters: [], latest: null, next_quarter: null, current_year: null, next_earnings_date: null, notes: [], ...over }
}

/** Two US holdings, nothing published, every read working. */
export function quietSources(over: Partial<GatherSources> = {}): GatherSources {
  return {
    investments: async () => investments([position('US.NVDA'), position('US.AMZN')]),
    netWorth: async () => netWorth([tracked('NVDA', { name: 'NVIDIA Corporation' }), tracked('AMZN', { name: 'Amazon.com, Inc.' })]),
    planSettings: async () => ({ ...DEFAULT_PLANNING_SETTINGS, monthly_contribution: 2000 }),
    memories: async () => [],
    news: async () => ({ ticker: [], macro: [], contextual: [] }),
    macroNews: async () => ({ results: [], failed: false }),
    filings: async () => [],
    filingText: async () => '',
    earnings: async symbol => earnings(symbol),
    fedReleases: async () => [],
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

export function content(over: Partial<BriefContent> = {}): BriefContent {
  return { headline: 'A quiet session', summary: 'Nothing material changed.', developments: [], calls: [], watch: [], gaps: [], ...over }
}
