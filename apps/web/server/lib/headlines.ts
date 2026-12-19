import { filingHtmlToText } from './filing-text'
import { withNewsBackup } from './news-backup'
import type { NewsResult } from './search'

export type NewsArea = 'local' | 'global'
export interface Headlines {
  results: NewsResult[]
  failed: boolean
}

/** The owner's country when it has local feeds, from their IANA timezone. */
export function localCountry(timezone: string): { code: 'MY'; name: 'Malaysia' } | null {
  return timezone === 'Asia/Kuala_Lumpur' || timezone === 'Asia/Kuching'
    ? { code: 'MY', name: 'Malaysia' }
    : null
}

interface Feed {
  url: string
  domain: string
}

const MONEY = { url: 'https://www.malaymail.com/feed/rss/money', domain: 'malaymail.com' }

const FEEDS: Record<NewsArea, Feed[]> = {
  local: [
    { url: 'https://www.malaymail.com/feed/rss/malaysia', domain: 'malaymail.com' },
    MONEY,
    { url: 'https://www.nst.com.my/feed', domain: 'nst.com.my' },
    { url: 'https://www.freemalaysiatoday.com/feed/', domain: 'freemalaysiatoday.com' },
  ],
  global: [
    { url: 'https://feeds.bbci.co.uk/news/world/rss.xml', domain: 'bbc.co.uk' },
    { url: 'https://feeds.bbci.co.uk/news/business/rss.xml', domain: 'bbc.co.uk' },
    { url: 'https://www.channelnewsasia.com/api/v1/rss-outbound-feed?_format=xml&category=6311', domain: 'channelnewsasia.com' },
    { url: 'https://www.aljazeera.com/xml/rss/all.xml', domain: 'aljazeera.com' },
  ],
}

const MAX_BYTES = 1_048_576
const HOUR = 3_600_000
const TTL_MS = 10 * 60_000
const EXCLUDED = /\b(?:sports?|sukan|opinions?|pendapat|commentary|lifestyle|entertainment|hiburan)\b/i
const FOREIGN = /\b(?:world|international|dunia|antarabangsa|global)\b/i
const MALAYSIAN = /\b(?:malaysia(?:ns?)?|ringgit|bursa|klci|bank negara|kuala lumpur|putrajaya|selangor|johor|sabah|sarawak|penang|butterworth|perak|perlis|kedah|kelantan|terengganu|pahang|negeri sembilan|melaka|labuan|kuching)\b/i

function decode(raw: string): string {
  return filingHtmlToText(raw.replace(/<!\[CDATA\[|\]\]>/g, '').slice(0, 4096))
}

function text(raw: string): string {
  // Descriptions can contain HTML inside CDATA or XML-escaped HTML.
  return filingHtmlToText(decode(raw)).slice(0, 400).trim()
}

export function articleUrl(raw: string, domain?: string): URL | null {
  if (raw.length > 4096) return null
  let url: URL
  try {
    url = new URL(decode(raw))
  }
  catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password || (domain && url.hostname !== domain && !url.hostname.endsWith(`.${domain}`))) return null
  return url
}

interface Article {
  result: NewsResult
  at: number
  malaysia?: boolean
}

function parseFeed(xml: string, feed?: Feed, area?: NewsArea): Article[] {
  if (!/<rss\b/i.test(xml) || !/<channel\b/i.test(xml) || !/<\/channel>\s*<\/rss>/i.test(xml)) {
    throw new Error('Expected an RSS feed.')
  }
  const articles: Article[] = []
  // Bound the number of candidate titles before comparing them pairwise.
  for (const block of xml.split(/<item\b[^<>]*>/i, 201).slice(1)) {
    const item = block.split(/<\/item>/i, 1)[0]!
    const field = (tag: string) => {
      const open = new RegExp(`<${tag}(?:\\s[^<>]*)?>`).exec(item)
      if (!open) return ''
      const start = open.index + open[0].length
      const end = item.indexOf(`</${tag}>`, start)
      return end < 0 ? '' : item.slice(start, end)
    }
    const url = articleUrl(field('link'), feed?.domain)
    const at = Date.parse(text(field('pubDate')))
    if (!url || Number.isNaN(at)) continue

    if (feed) {
      const categories = [...item.matchAll(/<category\b[^<>]*>([\s\S]{0,512}?)<\/category>/gi)].map(m => text(m[1]!))
      const sections = url.pathname.split('/').slice(1, -1).slice(0, 3)
      const topics = [...sections, ...categories]
      if (topics.some(t => EXCLUDED.test(t)) || (area === 'local' && topics.some(t => FOREIGN.test(t)))) continue
    }

    const title = text(field('title'))
    if (!title) continue
    const content = text(field('description'))
    const article: Article = { at, result: { title, url: url.href, content, published_date: new Date(at).toISOString() } }
    if (feed === MONEY) {
      // A foreign dateline can still introduce a story about Malaysia.
      article.malaysia = MALAYSIAN.test(`${title} ${content} ${text(field('dc:subject'))}`)
      if (!article.malaysia && /^[A-Z ]+, [A-Z][a-z]+ \d/.test(content)) continue
    }
    articles.push(article)
  }
  return articles
}

function wording(title: string) {
  const words = new Set(title.toLowerCase().match(/[\p{L}\p{N}]+/gu))
  const numbers = title.match(/[+−-]?\d+(?:\.\d+)?%?/g)?.join()
  return { words, numbers }
}

function near(a: ReturnType<typeof wording>, b: ReturnType<typeof wording>): boolean {
  if (a.numbers !== b.numbers || !a.words.size) return false
  let shared = 0
  for (const word of a.words) if (b.words.has(word)) shared++
  return shared / (a.words.size + b.words.size - shared) >= 0.8
}

interface Story {
  title: ReturnType<typeof wording>
  feeds: Set<number>
  copies: NewsResult[]
  lead: number
  round: number
}

function rank(groups: Article[][], now: number, max: number): NewsResult[] {
  const recent = groups.flatMap((items, feed) => items
    .filter(({ at }) => at >= now - 48 * HOUR && at <= now + HOUR)
    .map(({ result, at }) => ({ result, at, feed })))
    .sort((a, b) => b.at - a.at)

  const stories: Story[] = []
  for (const { result, feed } of recent) {
    const title = wording(result.title)
    const story = stories.find(s => near(s.title, title))
    if (story) {
      story.feeds.add(feed)
      if (!story.copies.some(c => c.url === result.url)) story.copies.push(result)
    }
    else {
      stories.push({ title, feeds: new Set([feed]), copies: [result], lead: feed, round: 0 })
    }
  }

  // Within each coverage tier, take the newest story from each feed before its second.
  const rounds = new Map<string, number>()
  for (const story of stories) {
    const key = `${story.feeds.size}:${story.lead}`
    story.round = rounds.get(key) ?? 0
    rounds.set(key, story.round + 1)
  }
  return stories.sort((a, b) => b.feeds.size - a.feeds.size || a.round - b.round)
    .flatMap(s => s.copies).slice(0, Math.max(0, max))
}

async function readFeed(url: string, request: typeof fetch): Promise<string> {
  const response = await request(url, {
    headers: { 'User-Agent': 'RSS Reader/1.0' },
    signal: AbortSignal.timeout(8_000),
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('Feed unavailable.')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let xml = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) return xml + decoder.decode()
    size += value.byteLength
    if (size > MAX_BYTES) {
      await reader.cancel()
      throw new Error('Feed too large.')
    }
    xml += decoder.decode(value, { stream: true })
  }
}

export function recentNews(items: NewsResult[]): NewsResult[] {
  const oldest = Date.now() - 30 * 24 * HOUR
  const seen = new Set<string>()
  return items.filter(item => {
    const key = `${item.url} ${item.title}`
    if (seen.has(key) || (item.published_date && Date.parse(item.published_date) < oldest)) return false
    seen.add(key)
    return true
  }).sort((a, b) => (b.published_date ?? '').localeCompare(a.published_date ?? ''))
}

export async function readSyndicatedFeed(url: string): Promise<NewsResult[]> {
  return parseFeed(await readFeed(url, fetch)).map(article => article.result)
}

const moneyArticles = defineCachedFunction(async () => parseFeed(await readFeed(MONEY.url, fetch), MONEY, 'local'), {
  name: 'malay-mail-money',
  maxAge: 15 * 60,
  swr: false,
})

export async function getMalaysiaMarketNews(max: number): Promise<Headlines> {
  const primary = moneyArticles().then(articles => {
    const now = Date.now()
    const results = articles.filter(a => a.malaysia && a.at <= now + HOUR).map(a => a.result)
    return { results, failed: false }
  })
  const { results, failed } = await withNewsBackup(primary, 'Bursa Malaysia KLCI ringgit Bank Negara', 'topic')
  return { results: recentNews(results).slice(0, max), failed }
}

const cache = new Map<NewsArea, { at: number, groups: Article[][] }>()

/** Newest, most widely carried first. At most `max` stories. failed: no feed of the area answered. */
export async function getHeadlines(area: NewsArea, timezone: string, now: Date, max = 30): Promise<Headlines> {
  if (area === 'local' && !localCountry(timezone)) return { results: [], failed: false }
  const hit = cache.get(area)
  if (hit && Date.now() - hit.at < TTL_MS) {
    return { results: rank(hit.groups, now.getTime(), max), failed: false }
  }
  const feeds = FEEDS[area]
  const responses = await Promise.all(feeds.map(feed => (feed === MONEY
    ? moneyArticles()
    : readFeed(feed.url, fetch).then(xml => parseFeed(xml, feed, area))).catch(() => null)))
  const groups = responses.filter(group => group !== null)
  if (groups.length === feeds.length) cache.set(area, { at: Date.now(), groups })
  return { results: rank(groups, now.getTime(), max), failed: groups.length === 0 }
}
