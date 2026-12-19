import type { OwnerVerdict } from '../../../types/agents'
import type { TtmCashflow } from '../cashflow-series'
import type { EarningsSurprise } from '../earnings-surprise'
import type { FinancialMetrics } from '../yahoo'
import { revision, type Candidate } from './ideas'

/** What the app's own research agents last concluded about a symbol. */
export interface LatestDebate {
  runId: string
  rating: string
  /** The agents' own rating, when the valuation check lowered it to `rating`. */
  cappedFrom: string | null
  ownerVerdict: OwnerVerdict | null
  finishedAt: string
}

const DAY_MS = 86_400_000
const DEBATE_FRESH_DAYS = 7
const FUND_TYPES = new Set(['ETF', 'MUTUALFUND'])
// Deposits and loans can dominate operating cash flow. Yahoo's Credit Services also includes payment networks.
const LENDERS_AND_INSURERS = /\b(banks?|insurance(?! brokers)|mortgage finance|reit - mortgage|consumer finance|lenders?|lending)\b/i

const times = (n: number): string => n.toFixed(1)
/** Yahoo gives shares of one: 0.12 is 12%. */
const share = (n: number): string => `${(n * 100).toFixed(1)}%`
const signed = (n: number): string => `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`
const short = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

/** Where the price stands in its year's range, as a share and never as a price: the app shows prices. */
function rangePlace(m: FinancialMetrics, quote: { price: number; currency: string | null } | undefined): string | null {
  const { fifty_two_week_low: low, fifty_two_week_high: high } = m
  if (!quote?.currency || quote.currency !== m.currency || low === null || high === null || high <= low) return null
  if (quote.price < low || quote.price > high) return null
  const place = (quote.price - low) / (high - low) * 100
  if (place >= 100) return 'The price is at its 52-week high.'
  if (place <= 0) return 'The price is at its 52-week low.'
  return `The price is ${place.toFixed(0)}% of the way from its 52-week low to its 52-week high.`
}

function estimateTrend(e: EarningsSurprise | undefined): string | null {
  const year = e?.current_year
  const parts: string[] = []
  const { current, d90 } = year?.eps_trend ?? { current: null, d90: null }
  if (current !== null && current < 0) parts.push('a loss is expected')
  else if (d90 !== null && d90 < 0) parts.push('a loss was expected 90 days ago')
  else if (current !== null && d90 !== null && d90 > 0) parts.push(`${signed((current - d90) / d90 * 100)} in 90 days`)
  const { up_30d: up, down_30d: down } = year?.revisions ?? { up_30d: null, down_30d: null }
  if (up !== null && down !== null) parts.push(`${up} raised, ${down} cut in the last 30 days`)
  return parts.length ? `Analysts' profit estimate for this fiscal year: ${parts.join('; ')}.` : null
}

/** One holding's price against its business, in words. Names what Yahoo did not have, so silence is not taken for a good sign. */
export function describeValuation(
  m: FinancialMetrics,
  quote: { price: number; currency: string | null } | undefined,
  earnings: EarningsSurprise | undefined,
  cashflow: TtmCashflow | null,
): string | null {
  const range = rangePlace(m, quote)
  if (FUND_TYPES.has(m.quote_type ?? '')) {
    if (m.pe_ratio === null && !range) return null
    return [
      'This is a fund, so it has no earnings, margins, debt or analyst estimates of its own.',
      ...(m.pe_ratio === null ? [] : [m.pe_ratio < 0 ? 'Its holdings recorded a trailing loss.' : `What it holds trades at about ${times(m.pe_ratio)} times trailing earnings.`]),
      ...(range ? [range] : []),
    ].join(' ')
  }
  const missing: string[] = []
  const has = (label: string, value: number | null, say: (n: number) => string): string[] => {
    if (value !== null) return [say(value)]
    missing.push(label)
    return []
  }
  const freeCashFlow = (): string[] => {
    if (LENDERS_AND_INSURERS.test(m.industry ?? '')) return []
    if (!cashflow) {
      missing.push('free cash flow')
      return []
    }
    const currency = cashflow.source.startsWith('SEC') ? 'USD' : m.financial_currency
    const cashYield = m.market_cap && m.market_cap > 0 && m.currency && m.currency === m.financial_currency && m.currency === currency
      ? `, ${share(cashflow.fcf / m.market_cap)} of the market value` : ''
    return [`free cash flow ${short.format(cashflow.fcf)}${currency ? ` ${currency}` : ''} in the year to ${cashflow.period_end}${cashYield}`]
  }
  const lines = [
    ['Price to earnings', [
      ...has('trailing P/E', m.pe_ratio, n => n < 0 ? 'trailing loss' : `${times(n)} trailing`),
      ...has('forward P/E', m.forward_pe, n => n < 0 ? 'expected loss' : `${times(n)} forward`),
    ]],
    ['Latest quarter against a year ago', [...has('revenue growth', m.revenue_growth, n => `revenue ${signed(n * 100)}`), ...has('earnings growth', m.earnings_growth, n => `earnings ${signed(n * 100)}`)]],
    ['Quality', [
      ...has('operating margin', m.operating_margin, n => `operating margin ${share(n)}`), ...has('net margin', m.profit_margin, n => `net margin ${share(n)}`),
      ...freeCashFlow(),
      // Yahoo gives this one in percent already.
      ...has('debt to equity', m.debt_to_equity, n => n < 0 ? 'negative equity' : `debt is ${n.toFixed(0)}% of equity`),
    ]],
  ] as const
  if (!range && lines.every(([, parts]) => parts.length === 0)) return null
  const trend = estimateTrend(earnings)
  return [
    ...lines.flatMap(([title, parts]) => parts.length ? [`${title}: ${parts.join(', ')}.`] : []),
    ...(range ? [range] : []),
    ...(trend ? [trend] : []),
    ...(missing.length ? [`Not available: ${missing.join(', ')}.`] : []),
  ].join(' ')
}

export function describeDebate(debate: LatestDebate, now: Date): string {
  const ageMs = now.getTime() - Date.parse(debate.finishedAt)
  const age = Math.max(0, Math.floor(ageMs / DAY_MS))
  return [
    `The app's research agents rated it "${debate.rating}"${debate.cappedFrom ? `, lowered from "${debate.cappedFrom}" because of its valuation` : ''}.`,
    ...(debate.ownerVerdict ? [`For the owner's position they said "${debate.ownerVerdict}".`] : []),
    `Finished ${debate.finishedAt.slice(0, 10)}, ${age === 1 ? '1 day' : `${age} days`} ago.`,
    ...(ageMs > DEBATE_FRESH_DAYS * DAY_MS ? ['OLDER THAN SEVEN DAYS: use it as background, and say what has changed since.'] : []),
  ].join(' ')
}

export function describeIdea({ facts: f, score }: Candidate, at: Date): string {
  const estimate = (then: number | null) => {
    const change = revision(f.current, then)
    return change === null ? 'unknown' : signed(change * 100)
  }
  return [
    `New idea as of ${at.toISOString().slice(0, 10)}.`,
    ...(score === null ? [] : [`Screen score ${score.toFixed(1)} out of 100 against peers for quality, value and estimate changes.`]),
    `${f.sector}, ${f.industry}, ${f.country}. Listed on ${f.exchange} since ${new Date(f.firstTradeDateMilliseconds).toISOString().slice(0, 10)}.`,
    `Market value USD ${short.format(f.marketCap)}, average daily turnover about USD ${short.format(f.averageDailyVolume3Month * f.regularMarketPrice)}.`,
    `Price is ${times(f.regularMarketPrice / f.epsTrailingTwelveMonths)} times trailing earnings${f.forwardPE ? `, ${times(f.forwardPE)} forward` : ''}.`,
    `Annual free cash flow ${f.financialCurrency} ${short.format(f.freeCashFlow)}${f.financialCurrency === 'USD' ? `, ${share(f.freeCashFlow / f.marketCap)} of market value` : ''}.`,
    `Return on assets ${f.returnOnAssets === null ? 'unknown' : share(f.returnOnAssets)}, operating margin ${f.operatingMargin === null ? 'unknown' : share(f.operatingMargin)}.`,
    `Revenue growth ${f.revenueGrowth === null ? 'unknown' : share(f.revenueGrowth)}, debt to equity ${f.debtToEquity === null ? 'unknown' : times(f.debtToEquity) + '%'}.`,
    `This year's profit estimate changed by ${estimate(f.d30)} in 30 days and ${estimate(f.d90)} in 90 days.`,
  ].join(' ')
}
