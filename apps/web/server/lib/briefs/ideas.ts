import { z } from 'zod'
import type { CallAction } from '../../../types/briefs'
import type { FullPortfolio } from '../holdings'
import type { InvestmentPortfolio } from '../investment-portfolio'
import { symbolKey } from './listing'

const SCREENS = ['undervalued_large_caps', 'undervalued_growth_stocks', 'growth_technology_stocks', 'most_actives'] as const
export type Screen = typeof SCREENS[number]
export const SCREEN_KEY = 'ideas_last_screen'
const finite = z.number().finite()
const optional = finite.nullish().transform(n => n ?? null)

const quoteSchema = z.object({
  symbol: z.string().regex(/^[A-Z]{1,5}(-[AB])?$/),
  longName: z.string().trim().nullish().transform(v => v || null), shortName: z.string().trim().nullish().transform(v => v || null),
  currency: z.literal('USD'), exchange: z.enum(['NYQ', 'ASE', 'NMS', 'NGM', 'NCM']),
  quoteType: z.literal('EQUITY'), typeDisp: z.string().regex(/^equity$/i).nullish().transform(v => v ?? null),
  marketCap: finite.min(5e9), regularMarketPrice: finite.min(5), averageDailyVolume3Month: finite.positive(),
  firstTradeDateMilliseconds: z.union([finite.int(), z.date().transform(d => d.getTime())]),
  epsTrailingTwelveMonths: finite.positive(), forwardPE: optional,
})
const detailsSchema = z.object({
  sector: z.string().trim().min(1), industry: z.string().trim().min(1), country: z.string().trim().min(1),
  freeCashFlow: finite.positive(), financialCurrency: z.string().regex(/^[A-Z]{3}$/),
  returnOnAssets: optional, operatingMargin: optional, revenueGrowth: optional, debtToEquity: optional,
  current: optional, d30: optional, d90: optional,
})
type Quote = z.infer<typeof quoteSchema>
type Details = z.infer<typeof detailsSchema>
export type Candidate = { symbol: string; name: string; score: number | null; facts: Quote & Details }
export type RankedCandidate = Candidate & { score: number }

export interface ScreenSources {
  page(id: Screen, start: number): Promise<{ total: number; quotes: unknown[] }>
  details(symbol: string): Promise<unknown>
}

export function portfolioExclusions(inv: InvestmentPortfolio | null, net: FullPortfolio | null): string[] | null {
  if (!inv || inv.status === 'unavailable' || inv.unread_accounts.length) return null
  if (!net || net.ghostfolio_status !== 'ok' || net.moomoo_status !== 'ok' || net.positions_unavailable) return null
  return [
    ...inv.positions.filter(p => p.qty !== 0).map(p => p.symbol),
    ...[...net.positions, ...net.moomoo_live, ...net.moomoo_paper].filter(p => p.quantity !== 0).map(p => p.symbol),
  ]
}

export function recentExclusions(
  calls: { symbol: string; action: CallAction }[],
  debates: { symbol: string; rating: string | null }[],
  rejected: { symbol: string }[],
): string[] {
  const recommendations = calls.filter(c => c.action !== 'hold' && c.action !== 'no_view')
  const adverse = debates.filter(d => d.rating !== 'buy' && d.rating !== 'strong-buy')
  return [...new Set([...recommendations, ...adverse, ...rejected].map(r => r.symbol))]
}

// Some classes have independent tickers instead of a suffix.
const CLASSES = [
  ['GOOG', 'GOOGL'], ['FOX', 'FOXA'], ['NWS', 'NWSA'], ['LEN', 'LENB'],
  ['UAA', 'UA'], ['FWONA', 'FWONK'], ['LBRDA', 'LBRDK'], ['LBTYA', 'LBTYB', 'LBTYK'],
  ['BATRA', 'BATRK'], ['Z', 'ZG'], ['CWEN', 'CWENA'], ['BF', 'BFA', 'BFB'], ['BRK', 'BRKA', 'BRKB'],
]
function issuer(symbol: string): string {
  const key = symbolKey(symbol)
  if (!key.startsWith('US.')) return key
  const code = key.slice(3).split('.')[0]!
  return CLASSES.find(group => group.includes(code))?.[0] ?? code
}

export function excludedIssuer(symbol: string, excluded: readonly string[]): boolean {
  const key = issuer(symbol)
  return excluded.some(s => issuer(s) === key)
}

const OTHER_SECURITY = /\b(preferred|preference|warrants?|units?|rights?|debentures?|depositary shares|acquisition corp(?:oration)?|etf|fund)\b/i
function eligibleQuote(raw: unknown, now: Date): Quote | null {
  const q = quoteSchema.safeParse(raw).data
  if (!q || !(q.longName || q.shortName) || OTHER_SECURITY.test([q.longName, q.shortName].join(' '))) return null
  if (q.regularMarketPrice * q.averageDailyVolume3Month < 20e6) return null
  const cutoff = new Date(now)
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 24)
  if (q.firstTradeDateMilliseconds === 0 || !Number.isFinite(new Date(q.firstTradeDateMilliseconds).getTime()) || q.firstTradeDateMilliseconds > +cutoff) return null
  return q
}

export function revision(current: number | null, then: number | null): number | null {
  return current === null || !then ? null : (current - then) / Math.abs(then)
}

// Deposits and loans can dominate operating cash flow. Yahoo's Credit Services also includes payment networks.
const LENDERS_AND_INSURERS = /\b(banks?|insurance(?! brokers)|mortgage finance|reit - mortgage|consumer finance|lenders?|lending)\b/i
export const isLenderOrInsurer = (industry: string | null): boolean => LENDERS_AND_INSURERS.test(industry ?? '')

type Measure = (facts: Candidate['facts']) => number | null

function scoreOf(candidate: Candidate, all: Candidate[]): number {
  const sector = all.filter(c => c.facts.sector === candidate.facts.sector)
  const peers = sector.length >= 5 ? sector : all
  const percentile = (measure: Measure) => {
    const value = measure(candidate.facts)
    if (value === null) return 0.25
    let points = 0
    let count = 0
    for (const peer of peers) {
      if (peer === candidate) continue
      const other = measure(peer.facts)
      if (other === null) continue
      count++
      points += value > other ? 1 : value === other ? 0.5 : 0
    }
    return count ? points / count : 0.5
  }
  const quality = (
    percentile(f => f.returnOnAssets)
    + percentile(f => f.operatingMargin)
    + percentile(f => f.debtToEquity === null ? null : -f.debtToEquity)
  ) / 3
  const earningsYield = percentile(f => f.forwardPE ? 1 / f.forwardPE : f.epsTrailingTwelveMonths / f.regularMarketPrice)
  const cashYield = percentile(f => f.financialCurrency === 'USD' && !isLenderOrInsurer(f.industry) ? f.freeCashFlow / f.marketCap : null)
  const value = isLenderOrInsurer(candidate.facts.industry) ? earningsYield : (earningsYield + cashYield) / 2
  const revisions = (percentile(f => revision(f.current, f.d30)) + percentile(f => revision(f.current, f.d90))) / 2
  return 40 * quality + 30 * value + 30 * revisions
}

function rank(candidates: Candidate[]): RankedCandidate[] {
  const ranked = candidates.map(c => ({ ...c, score: scoreOf(c, candidates) }))
    .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol))
  const best: RankedCandidate[] = []
  for (const c of ranked) {
    if (best.filter(b => b.facts.sector === c.facts.sector).length < 3) best.push(c)
    if (best.length === 15) break
  }
  return best
}

export function candidateFor(raw: unknown, details: unknown, now: Date): Candidate | null {
  const quote = eligibleQuote(raw, now)
  const data = detailsSchema.safeParse(details).data
  if (!quote || !data || /^(Energy|Basic Materials)$/i.test(data.sector)) return null
  const name = quote.longName || quote.shortName!
  const receipt = /\b(adr|ads|depositary)\b/i.test([quote.longName, quote.shortName].join(' '))
  if (/\bbanks?\b/i.test(data.industry) && (data.country !== 'United States' || receipt)) return null
  const facts = { ...quote, ...data }
  return { symbol: symbolKey(quote.symbol), name, facts, score: null }
}

export function readCandidate(row: { symbol: string; facts: unknown; score: unknown }, now: Date): RankedCandidate | null {
  const candidate = candidateFor(row.facts, row.facts, now)
  const score = finite.min(0).max(100).safeParse(row.score).data
  return candidate && candidate.symbol === row.symbol && score !== undefined ? { ...candidate, score } : null
}

async function collectQuotes(sources: ScreenSources, now: Date, excluded: readonly string[]): Promise<Quote[]> {
  const screens: Quote[][] = []
  for (const id of SCREENS) {
    const quotes: Quote[] = []
    const limit = id === 'most_actives' ? 200 : Infinity
    let start = 0
    while (true) {
      const page = await sources.page(id, start)
      if (!Number.isSafeInteger(page.total) || page.total < 0 || (!page.quotes.length && start < page.total)) throw new Error('Incomplete Yahoo screen')
      for (const raw of page.quotes.slice(0, limit - start)) {
        const q = eligibleQuote(raw, now)
        if (q && !excludedIssuer(q.symbol, excluded)) quotes.push(q)
      }
      start += page.quotes.length
      if (start >= Math.min(page.total, limit)) break
    }
    screens.push(quotes)
  }
  const selected = new Map<string, Quote>()
  while (screens.some(screen => screen.length)) {
    for (const screen of screens) {
      let q = screen.shift()
      while (q && selected.has(q.symbol)) q = screen.shift()
      if (q) selected.set(q.symbol, q)
      if (selected.size === 160) return [...selected.values()]
    }
  }
  return [...selected.values()]
}

export function rateLimited(err: unknown): boolean {
  if (err && typeof err === 'object' && 'code' in err && err.code === 429) return true
  return /\b429\b|too many requests/i.test(String(err))
}

export async function screenIdeas(sources: ScreenSources, now: Date, excluded: readonly string[], signal?: AbortSignal): Promise<RankedCandidate[]> {
  const quotes = await collectQuotes(sources, now, excluded)
  const candidates: Candidate[] = []
  let failed = 0
  for (const q of quotes) {
    let details: unknown
    try {
      details = await sources.details(symbolKey(q.symbol))
    }
    catch (err) {
      signal?.throwIfAborted()
      if (rateLimited(err)) throw err
    }
    if (details == null) {
      failed++
      continue
    }
    const candidate = candidateFor(q, details, now)
    if (candidate) candidates.push(candidate)
  }
  if (failed * 3 > quotes.length) throw new Error('More than a third of Yahoo details requests failed')
  return rank(candidates)
}
