import { symbolKey } from './briefs/listing'
import { mentionsSymbol } from './briefs/subjects'
import { articleUrl, readSyndicatedFeed, recentNews, type Headlines } from './headlines'
import { withNewsBackup } from './news-backup'
import type { NewsResult } from './search'
import { toYahooSymbol, yahooClient } from './yahoo'

let slots = 4
const waiting: Array<() => void> = []

async function limited<T>(read: () => Promise<T>): Promise<T> {
  if (slots) slots--
  else await new Promise<void>(resolve => waiting.push(resolve))
  try {
    return await read()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else slots++
  }
}

const feed = defineCachedFunction((symbol: string) => limited(() =>
  readSyndicatedFeed(`https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}&region=US&lang=en-US`),
), { name: 'yahoo-news-feed', maxAge: 15 * 60, swr: false })

const search = defineCachedFunction((query: string) => limited(async (): Promise<NewsResult[]> => {
  const response = await yahooClient.search(query, { newsCount: 20, quotesCount: 0 }, {
    fetchOptions: { signal: AbortSignal.timeout(8_000) },
  })
  return response.news.flatMap(item => {
    const url = articleUrl(item.link)
    const time = item.providerPublishTime
    const date = new Date(typeof time === 'number' ? time * 1000 : time)
    if (!url || !item.title?.trim() || !Number.isFinite(date.getTime())) return []
    return [{ title: item.title, url: url.href, content: '', published_date: date.toISOString() }]
  })
}), { name: 'yahoo-news-search', maxAge: 15 * 60, swr: false })

async function company(symbol: string, name?: string): Promise<Headlines> {
  const results = recentNews(await feed(symbol))
  if (results.length < 5 && name && name !== symbol) {
    try {
      return { results: recentNews([...results, ...await search(name)]), failed: false }
    } catch {
      return { results, failed: true }
    }
  }
  return { results, failed: false }
}

export async function stockNews(symbol: string, max: number, companyName?: string): Promise<Headlines> {
  const listing = symbolKey(symbol)
  const ticker = toYahooSymbol(listing)
  const name = companyName?.trim()
  const query = name && name !== ticker ? `${name} ${ticker}` : ticker
  const { results, failed } = await withNewsBackup(company(ticker, name), query, 'stock')
  const names = new Map([[listing, name ?? '']])
  const ranked = recentNews(results).map(item => ({
    item,
    score: mentionsSymbol(item.title, listing, names) ? 2 : Number(mentionsSymbol(item.content, listing, names)),
  }))
  return { results: ranked.sort((a, b) => b.score - a.score).slice(0, max).map(r => r.item), failed }
}

/** A peer or index may be quiet even when its feed is working. */
export async function yahooNews(query: string, max: number, ms?: number): Promise<NewsResult[]> {
  const q = query.trim()
  const symbol = /^[A-Z0-9^][A-Z0-9.^=_-]*$/.test(q)
  // CPI and OPEC look like symbols but only the search knows them.
  const primary = symbol
    ? feed(toYahooSymbol(symbolKey(q))).then(found => found.length || !/^[A-Z]+$/.test(q) ? found : search(q))
    : search(q)
  const answer = await withNewsBackup(primary.then(results => ({ results, failed: false })), q, 'topic', ms)
  if (answer.failed) throw new Error('News lookup failed')
  return recentNews(answer.results).slice(0, max)
}
