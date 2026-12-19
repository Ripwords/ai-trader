import type { Market } from '../../types/briefs'
import type { NewsResult } from './search'
import { marketForSymbol } from './briefs/calendar'
import { symbolKey } from './briefs/listing'
import { getMalaysiaMarketNews } from './headlines'
import { stockNews, yahooNews } from './yahoo-news'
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

const MACRO_QUERIES: Record<Exclude<Market, 'MY'>, readonly string[]> = {
  // The index feeds are mostly stock picks. These topics bring market reporting.
  US: ['stock market today', 'Treasury yields', 'Federal Reserve', 'inflation data'],
  HK: ['^HSI', 'Hang Seng'],
  SG: ['Singapore stocks'],
  CN: ['000001.SS', 'China stocks'],
  JP: ['^N225', 'Bank of Japan'],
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
  const results = await within(yahooNews(query, max, ms), ms, null)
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
  const market = marketForSymbol(symbolKey(args.symbol)) ?? 'US'
  const [tickerRes, macroRes, angleRes] = await Promise.all([
    within(stockNews(args.symbol, maxResults, args.companyName), SEARCH_MS, { results: [], failed: true }),
    getMacroNews(market, args.forBrief ? maxResults : MACRO_CAP),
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
function interleave(groups: NewsResult[][]): NewsResult[] {
  const out: NewsResult[] = []
  const seen = new Set<string>()
  const max = Math.max(0, ...groups.map(g => g.length))
  for (let i = 0; i < max; i++) {
    for (const g of groups) {
      const item = g[i]
      if (!item) continue
      const key = item.title.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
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

export async function getMacroNews(market: Market, maxResults = MACRO_CAP): Promise<MacroNews> {
  if (market === 'MY') return within(getMalaysiaMarketNews(maxResults), SEARCH_MS, { results: [], failed: true })
  const groups = await Promise.all(MACRO_QUERIES[market].map(q => safeSearch(q, maxResults)))
  const anyFailed = groups.some(g => g.failed)
  const results = interleave(groups.map(g => g.results))
  return { results, failed: anyFailed && results.length === 0, ...(anyFailed && results.length > 0 ? { partial: true } : {}) }
}
