import type { Market } from '../../types/briefs'
import type { NewsResult } from './search'
import { searchWithFallback } from './search'
import { deriveAngles } from './contextual-news-angles'
import { within } from './within'

export interface ContextualNews {
  ticker: NewsResult[]
  macro: NewsResult[]
  contextual: NewsResult[]
  error?: string
  /** The groups behind `error`. A failed group is an outage, not a quiet day. */
  failed?: Array<'ticker' | 'macro' | 'contextual'>
}

export interface GetContextualNewsArgs {
  symbol: string
  companyName?: string
  maxResults?: number
  /** False skips the model-written sector and peer queries. */
  angles?: boolean
  /** The brief folds syndicated stories before limiting the market news. */
  forBrief?: boolean
}

// Fixed, ticker-agnostic queries → covers rates/monetary policy + broad market.
const MACRO_QUERIES: Record<Market, readonly string[]> = {
  US: [
    'Federal Reserve interest rate decision FOMC inflation',
    'US stock market today S&P 500 Nasdaq selloff rally bond yields',
  ],
  HK: ['Hang Seng index Hong Kong stocks today'],
  SG: ['Straits Times Index Singapore stocks MAS policy'],
  MY: ['Bursa Malaysia KLCI ringgit Bank Negara'],
  CN: ['China stocks CSI 300 PBOC stimulus policy'],
  JP: ['Nikkei Topix Bank of Japan yen'],
}

const MACRO_CAP = 4
const CONTEXTUAL_CAP = 6
// The brief allows 25 seconds for the whole lookup, including searches after the model answers.
const SEARCH_MS = 22_000
const ANGLES_MS = 8_000
const PEER_SEARCH_MS = 10_000

interface SafeSearchResult {
  results: NewsResult[]
  failed: boolean
}

async function safeSearch(query: string, max: number, ms = SEARCH_MS): Promise<SafeSearchResult> {
  const results = await within(searchWithFallback('news', query, max), ms, null)
  return { results: results ?? [], failed: results === null }
}

async function angleNews({ symbol, companyName, angles }: GetContextualNewsArgs) {
  if (angles === false) return { results: [], failed: false }
  const derived = await within(deriveAngles({ symbol, companyName }), ANGLES_MS, { queries: [], failed: true })
  const results = await Promise.all(derived.queries.map(q => safeSearch(q, 4, PEER_SEARCH_MS)))
  return { results, failed: derived.failed }
}

export async function getContextualNews(
  args: GetContextualNewsArgs,
): Promise<ContextualNews> {
  const maxResults = args.maxResults ?? 10
  const tickerQuery = args.companyName
    ? `${args.companyName} ${args.symbol}`
    : args.symbol

  const [tickerRes, macroRes, angleRes] = await Promise.all([
    safeSearch(tickerQuery, maxResults),
    getMacroNews('US', args.forBrief ? maxResults : MACRO_CAP),
    angleNews(args),
  ])

  const contextualRaw = angleRes.results.flatMap(r => r.results)
  const contextualFailed = angleRes.results.some(r => r.failed)

  const seen = new Set<string>()
  const take = (items: NewsResult[], cap: number): NewsResult[] => {
    const out: NewsResult[] = []
    for (const it of items) {
      if (!it?.url) continue
      const key = args.forBrief ? `${it.url} ${it.title}` : it.url
      if (seen.has(key)) continue
      seen.add(key)
      out.push(it)
      if (out.length >= cap) break
    }
    return out
  }

  const macroFailed = macroRes.failed || (args.forBrief && macroRes.partial)
  const failures: string[] = []
  if (tickerRes.failed) failures.push('ticker news search failed')
  if (macroFailed) failures.push('macro news search failed')
  if (angleRes.failed) failures.push('angle derivation failed')
  else if (contextualFailed) failures.push('sector/peer news search failed')

  // Ticker wins URL ties, then macro, then contextual.
  const result: ContextualNews = {
    ticker: take(tickerRes.results, maxResults),
    macro: take(macroRes.results, args.forBrief ? Infinity : MACRO_CAP),
    contextual: take(contextualRaw, CONTEXTUAL_CAP),
  }

  if (failures.length) {
    result.error = failures.join('; ')
    result.failed = [
      ...(tickerRes.failed ? ['ticker' as const] : []),
      ...(macroFailed ? ['macro' as const] : []),
      ...(angleRes.failed || contextualFailed ? ['contextual' as const] : []),
    ]
  }

  return result
}

// Round-robin merge: takes index 0 of each group, then index 1, etc.,
// skipping exhausted groups. This keeps every group fairly represented
// once a downstream cap is applied.
function interleave<T>(groups: T[][]): T[] {
  const out: T[] = []
  const max = Math.max(0, ...groups.map(g => g.length))
  for (let i = 0; i < max; i++) {
    for (const g of groups) {
      const item = g[i]
      if (item !== undefined) out.push(item)
    }
  }
  return out
}

export interface MacroNews {
  results: NewsResult[]
  failed: boolean
  /** Some searches failed and others answered. */
  partial?: true
}

const MACRO_TTL_MS = 10 * 60 * 1000
const macroCache = new Map<string, { at: number; data: NewsResult[] }>()

export async function getMacroNews(market: Market, maxResults = MACRO_CAP): Promise<MacroNews> {
  const key = `${market}:${maxResults}`
  const hit = macroCache.get(key)
  if (hit && Date.now() - hit.at < MACRO_TTL_MS) {
    return { results: hit.data, failed: false }
  }
  const groups = await Promise.all(MACRO_QUERIES[market].map(q => safeSearch(q, maxResults)))
  const anyFailed = groups.some(g => g.failed)
  const results = interleave(groups.map(g => g.results))
  // Never cache a partial/failed fetch — retry next call even if we got some results.
  if (!anyFailed) {
    macroCache.set(key, { at: Date.now(), data: results })
  }
  return { results, failed: anyFailed && results.length === 0, ...(anyFailed && results.length > 0 ? { partial: true } : {}) }
}
