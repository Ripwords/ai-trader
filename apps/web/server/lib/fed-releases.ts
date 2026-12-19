/** Federal Reserve monetary-policy press releases, from the Board's own RSS feed. */
import { filingHtmlToText } from './filing-text'

const FEED_URL = 'https://www.federalreserve.gov/feeds/press_monetary.xml'
const RELEASE_ORIGIN = 'https://www.federalreserve.gov/'
const MAX_RELEASES = 4
const TEXT_MAX_CHARS = 4_000
const TIMEOUT_MS = 10_000

export interface FedFeedItem {
  title: string
  url: string
  publishedAt: string
}

export interface FedRelease extends FedFeedItem {
  /** Null when the release page could not be read. */
  text: string | null
}

async function getText(url: string): Promise<string> {
  const { ofetch } = await import('ofetch')
  return ofetch(url, { responseType: 'text', timeout: TIMEOUT_MS, retry: 1 })
}

export function parseFedFeed(xml: string): FedFeedItem[] {
  const out: FedFeedItem[] = []
  for (const [, item = ''] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const field = (tag: string): string => {
      const raw = item.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? ''
      return filingHtmlToText(raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim()
    }
    const at = Date.parse(field('pubDate'))
    const url = field('link')
    const title = field('title')
    if (!title || Number.isNaN(at) || !url.startsWith(RELEASE_ORIGIN)) continue
    out.push({ title, url, publishedAt: new Date(at).toISOString() })
  }
  return out
}

function articleText(html: string): string | null {
  const start = html.indexOf('id="article"')
  if (start < 0) return null
  const end = html.indexOf('id="lastUpdate"', start)
  const block = html.slice(html.lastIndexOf('<', start), end < 0 ? undefined : html.lastIndexOf('<', end))
  return filingHtmlToText(block).slice(0, TEXT_MAX_CHARS) || null
}

/** Newest first. Throws when the feed itself cannot be read. */
export async function getFedReleases(since: Date): Promise<FedRelease[]> {
  const xml = await getText(FEED_URL)
  if (!xml.includes('<rss')) throw new Error('The Federal Reserve feed did not return a feed.')
  const recent = parseFedFeed(xml).filter(r => Date.parse(r.publishedAt) >= since.getTime()).slice(0, MAX_RELEASES)
  return Promise.all(recent.map(async r => ({ ...r, text: await getText(r.url).then(articleText).catch(() => null) })))
}
