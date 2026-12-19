import type { EarningsSurprise } from '../earnings-surprise'
import type { FinancialMetrics } from '../yahoo'

/** What the app's own research agents last concluded about a symbol. */
export interface LatestDebate {
  runId: string
  rating: string
  /** The agents' own rating, when the valuation check lowered it to `rating`. */
  cappedFrom: string | null
  ownerVerdict: 'add' | 'hold' | 'trim' | 'do-not-add' | null
  finishedAt: string
}

const DAY_MS = 86_400_000
const DEBATE_FRESH_DAYS = 7
const FUND_TYPES = new Set(['ETF', 'MUTUALFUND'])

const times = (n: number): string => n.toFixed(1)
/** Yahoo gives shares of one: 0.12 is 12%. */
const share = (n: number): string => `${(n * 100).toFixed(1)}%`
const signed = (n: number): string => `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`
const short = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

/** Where the price stands in its year's range, as a share and never as a price: the app shows prices. */
function rangePlace(m: FinancialMetrics, quote: { price: number; currency: string | null } | undefined): string | null {
  const { fifty_two_week_low: low, fifty_two_week_high: high } = m
  if (!quote || quote.currency !== m.currency || low === null || high === null || high <= low) return null
  const place = (quote.price - low) / (high - low) * 100
  if (place >= 100) return 'The price is at its 52-week high.'
  if (place <= 0) return 'The price is at its 52-week low.'
  return `The price is ${place.toFixed(0)}% of the way from its 52-week low to its 52-week high.`
}

function estimateTrend(e: EarningsSurprise | undefined): string | null {
  const year = e?.current_year
  const parts: string[] = []
  const { current, d90 } = year?.eps_trend ?? { current: null, d90: null }
  if (current !== null && d90 !== null && d90 !== 0) parts.push(`${signed((current - d90) / Math.abs(d90) * 100)} in 90 days`)
  const { up_30d: up, down_30d: down } = year?.revisions ?? { up_30d: null, down_30d: null }
  if (up !== null && down !== null) parts.push(`${up} raised, ${down} cut in the last 30 days`)
  return parts.length ? `Analysts' profit estimate for this fiscal year: ${parts.join('; ')}.` : null
}

/** One holding's price against its business, in words. Names what Yahoo did not have, so silence is not taken for a good sign. */
export function describeValuation(m: FinancialMetrics, quote: { price: number; currency: string | null } | undefined, earnings: EarningsSurprise | undefined): string {
  const range = rangePlace(m, quote)
  if (FUND_TYPES.has(m.quote_type ?? '')) {
    return [
      'This is a fund, so it has no earnings, margins, debt or analyst estimates of its own.',
      ...(m.pe_ratio === null ? [] : [`What it holds trades at about ${times(m.pe_ratio)} times trailing earnings.`]),
      ...(range ? [range] : []),
    ].join(' ')
  }
  const missing: string[] = []
  const has = (label: string, value: number | null, say: (n: number) => string): string[] => {
    if (value !== null) return [say(value)]
    missing.push(label)
    return []
  }
  const cashYield = m.free_cash_flow !== null && m.market_cap && m.currency === m.financial_currency ? `, ${share(m.free_cash_flow / m.market_cap)} of the market value` : ''
  const lines = [
    ['Price to earnings', [...has('trailing P/E', m.pe_ratio, n => `${times(n)} trailing`), ...has('forward P/E', m.forward_pe, n => `${times(n)} forward`)]],
    ['Latest quarter against a year ago', [...has('revenue growth', m.revenue_growth, n => `revenue ${signed(n * 100)}`), ...has('earnings growth', m.earnings_growth, n => `earnings ${signed(n * 100)}`)]],
    ['Quality', [
      ...has('operating margin', m.operating_margin, n => `operating margin ${share(n)}`), ...has('net margin', m.profit_margin, n => `net margin ${share(n)}`),
      ...has('free cash flow', m.free_cash_flow, n => `free cash flow ${short.format(n)}${m.financial_currency ? ` ${m.financial_currency}` : ''} a year${cashYield}`),
      // Yahoo gives this one in percent already.
      ...has('debt to equity', m.debt_to_equity, n => `debt is ${n.toFixed(0)}% of equity`),
    ]],
  ] as const
  const trend = estimateTrend(earnings)
  return [
    ...lines.flatMap(([title, parts]) => parts.length ? [`${title}: ${parts.join(', ')}.`] : []),
    ...(range ? [range] : []),
    ...(trend ? [trend] : []),
    ...(missing.length ? [`Not available: ${missing.join(', ')}.`] : []),
  ].join(' ')
}

export function describeDebate(debate: LatestDebate, now: Date): string {
  const age = Math.max(0, Math.floor((now.getTime() - Date.parse(debate.finishedAt)) / DAY_MS))
  return [
    `The app's research agents rated it "${debate.rating}"${debate.cappedFrom ? `, lowered from "${debate.cappedFrom}" because of its valuation` : ''}.`,
    ...(debate.ownerVerdict ? [`For the owner's position they said "${debate.ownerVerdict}".`] : []),
    `Finished ${debate.finishedAt.slice(0, 10)}, ${age === 1 ? '1 day' : `${age} days`} ago.`,
    ...(age > DEBATE_FRESH_DAYS ? ['OLDER THAN SEVEN DAYS: use it as background, and say what has changed since.'] : []),
  ].join(' ')
}
