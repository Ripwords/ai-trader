import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const NOW = new Date('2026-12-19T12:00:00Z')
const MY = 'Asia/Kuala_Lumpur'
const MALAYSIA = 'https://www.malaymail.com/feed/rss/malaysia'
const MONEY = 'https://www.malaymail.com/feed/rss/money'
const NST = 'https://www.nst.com.my/feed'
const FMT = 'https://www.freemalaysiatoday.com/feed/'
const WORLD = 'https://feeds.bbci.co.uk/news/world/rss.xml'
const BUSINESS = 'https://feeds.bbci.co.uk/news/business/rss.xml'
const CNA = 'https://www.channelnewsasia.com/api/v1/rss-outbound-feed?_format=xml&category=6311'
const AJ = 'https://www.aljazeera.com/xml/rss/all.xml'

const rss = (...items: string[]) => `<rss version="2.0"><channel>${items.join('')}</channel></rss>`
function item(title: string, url: string, date = NOW.toUTCString(), fields = '') {
  return `<item><title>${title}</title><link>${url}</link><pubDate>${date}</pubDate>${fields}</item>`
}

const feeds: Record<string, string> = {}
const request = vi.fn(async (url: string, _init: RequestInit) => new Response(feeds[url] ?? rss()))
let getHeadlines: typeof import('../../server/lib/headlines')['getHeadlines']
let localCountry: typeof import('../../server/lib/headlines')['localCountry']

beforeEach(async () => {
  vi.resetModules()
  request.mockReset()
  for (const key of Object.keys(feeds)) delete feeds[key]
  vi.stubGlobal('fetch', request)
  ;({ getHeadlines, localCountry } = await import('../../server/lib/headlines'))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('weekend headlines', () => {
  it('covers both Malaysian zones and skips unsupported local areas without a gap', async () => {
    for (const zone of [MY, 'Asia/Kuching']) {
      expect(localCountry(zone)).toEqual({ code: 'MY', name: 'Malaysia' })
    }
    expect(localCountry('Asia/Singapore')).toBeNull()
    expect(await getHeadlines('local', 'Asia/Singapore', NOW)).toEqual({ results: [], failed: false })
    expect(request).not.toHaveBeenCalled()
  })

  it('starts the four global feeds together with a generic agent and an eight second deadline each', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const pending = getHeadlines('global', 'Europe/London', NOW)
    expect(request.mock.calls.map(([url]) => url).sort()).toEqual([WORLD, BUSINESS, CNA, AJ].sort())
    for (const [, init] of request.mock.calls) {
      expect(new Headers(init.headers).get('user-agent')).toMatch(/^[\w .\/-]+$/)
      expect(init.signal).toBeInstanceOf(AbortSignal)
    }
    expect(timeout.mock.calls).toEqual([[8000], [8000], [8000], [8000]])
    expect(await pending).toEqual({ results: [], failed: false })
  })

  it('reads CDATA, tags with attributes, escaped HTML, entities and dates with offsets', async () => {
    feeds[NST] = rss(`<item id="1">
      <title xml:lang="en"><![CDATA[Budget &amp; trade &#8212; <em>update</em>]]></title>
      <link><![CDATA[https://www.nst.com.my/news/regional/budget]]></link>
      <description><![CDATA[<p /><p>New <b>rules</b> today.</p><script>ignore</script>]]></description>
      <pubDate>Sat, 19 Dec 2026 19:05:00 +0800</pubDate></item>`)
    feeds[MALAYSIA] = rss(item('A &#039;plan&#039;', 'http://malaymail.com/news/malaysia/plan?x=1&amp;y=2',
      NOW.toUTCString(), `<description>&lt;p&gt;${'a'.repeat(500)}&lt;/p&gt;</description>`))
    const out = await getHeadlines('local', 'Asia/Kuching', NOW)
    expect(out.results).toEqual([
      { title: "A 'plan'", url: 'http://malaymail.com/news/malaysia/plan?x=1&y=2', content: 'a'.repeat(400), published_date: NOW.toISOString() },
      { title: 'Budget & trade — update', url: 'https://www.nst.com.my/news/regional/budget', content: 'New rules today.', published_date: '2026-12-19T11:05:00.000Z' },
    ])
  })

  it('keeps local sections in English and Malay and checks all categories and Money datelines', async () => {
    feeds[MALAYSIA] = rss(item('Local policy', 'https://www.malaymail.com/news/malaysia/2026/12/19/global-effects/123'))
    feeds[NST] = rss(item('Overseas', 'https://www.nst.com.my/world/region/a'),
      item('Final', 'https://www.nst.com.my/sports/football/b'))
    feeds[FMT] = rss(
      item('Berita tempatan', 'https://www.freemalaysiatoday.com/category/bahasa/tempatan/a'),
      item('Foreign trade', 'https://www.freemalaysiatoday.com/category/business/b', undefined,
        '<category>Business</category><category domain="topics"><![CDATA[World Business]]></category>'),
      item('Local exports', 'https://www.freemalaysiatoday.com/category/business/c', undefined, '<category>Local Business</category>'),
      item('Column', 'https://www.freemalaysiatoday.com/category/opinion/d'),
    )
    feeds[MONEY] = rss(
      item('Foreign rates', 'https://www.malaymail.com/news/money/a', undefined, '<description>TOKYO, Dec 19 — Rates rise.</description>'),
      item('Factory jobs', 'https://www.malaymail.com/news/money/b', undefined, '<description>KUALA LUMPUR, Dec 19 — Hiring.</description>'),
      item('Export rules', 'https://www.malaymail.com/news/money/c', undefined, '<description>LONDON, Dec 19 — Rules.</description><dc:subject>Malaysia,trade</dc:subject>'),
    )
    const out = await getHeadlines('local', MY, NOW)
    expect(request.mock.calls.map(([url]) => url).sort()).toEqual([MALAYSIA, MONEY, NST, FMT].sort())
    expect(out.results.map(r => r.title).sort()).toEqual(['Berita tempatan', 'Export rules', 'Factory jobs', 'Local exports', 'Local policy'])
  })

  it('preserves long article addresses while limiting the displayed text', async () => {
    const url = `https://www.bbc.co.uk/news/articles/${'a'.repeat(420)}`
    feeds[WORLD] = rss(item('b'.repeat(500), url, undefined,
      `<description><![CDATA[${'c'.repeat(5000)}]]></description>`))
    const out = await getHeadlines('global', MY, NOW)
    expect(out.results[0]).toMatchObject({ url, title: 'b'.repeat(400), content: 'c'.repeat(400) })
  })

  it('requires a title and an HTTP(S) page at that publisher and skips sport and opinion', async () => {
    feeds[WORLD] = rss(
      item('BBC', 'https://www.bbc.co.uk/news/articles/a?at_medium=RSS&amp;at_campaign=rss'),
      ...['https://www.bbc.co.uk.evil.test/a', 'https://evilbbc.co.uk/b', 'https://bbc.co.uk@evil.test/c',
        'https://www.aljazeera.com/news/d', 'ftp://www.bbc.co.uk/e', 'bad', 'https://bbc.co.uk/sport/f']
        .map(url => item('Invalid', url)),
      item('', 'https://www.bbc.co.uk/news/blank'),
    )
    feeds[AJ] = rss(...['sports', 'opinions', 'news'].map(section => item(section, `https://www.aljazeera.com/${section}/a`)))
    feeds[CNA] = rss(item('Comment', 'https://www.channelnewsasia.com/commentary/b'))
    const out = await getHeadlines('global', MY, NOW)
    expect(out.results.map(r => r.title).sort()).toEqual(['BBC', 'news'])
    expect(out.results.find(r => r.title === 'BBC')?.url).toContain('RSS&at_campaign=rss')
  })

  it('enforces both time boundaries even on a cache hit', async () => {
    feeds[WORLD] = rss(...['', 'invalid', '2026-12-17T11:59:59Z', '2026-12-17T12:00:00Z',
      '2026-12-19T13:00:00Z', '2026-12-19T13:00:01Z'].map((date, i) => item(String(i), `https://bbc.co.uk/news/${i}`, date)))
    expect((await getHeadlines('global', MY, NOW)).results.map(r => r.title)).toEqual(['4', '3'])
    const later = new Date(NOW.getTime() + 1000)
    expect((await getHeadlines('global', MY, later)).results.map(r => r.title)).toEqual(['5', '4'])
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('ranks distinct feed counts first, keeps copies together, then rotates feeds newest first', async () => {
    const flood = 'River floods close two major highways'
    const rate = 'Policy rate stays at 3%'
    feeds[WORLD] = rss(
      item('Older', 'https://bbc.co.uk/news/old', '2026-12-19T11:00:00Z'),
      item('Newest', 'https://bbc.co.uk/news/new'),
      item(flood, 'https://bbc.co.uk/news/flood', '2026-12-18T05:00:00Z'),
      item(rate, 'https://bbc.co.uk/news/rate'),
    )
    feeds[BUSINESS] = rss(item('Policy rate stays at 4%', 'https://bbc.co.uk/news/different', '2026-12-19T09:00:00Z'))
    feeds[CNA] = rss(item(flood.toUpperCase(), 'https://channelnewsasia.com/world/flood', '2026-12-18T06:00:00Z'),
      item(rate, 'https://channelnewsasia.com/business/a'))
    feeds[AJ] = rss(item(`${flood} today!`, 'https://www.aljazeera.com/news/flood', '2026-12-18T04:00:00Z'))
    const out = await getHeadlines('global', MY, NOW)
    expect(out.results.map(r => r.title)).toEqual([flood.toUpperCase(), flood, `${flood} today!`, rate, rate,
      'Newest', 'Policy rate stays at 4%', 'Older'])
    expect((await getHeadlines('global', MY, NOW, 2)).results).toEqual(out.results.slice(0, 2))
  })

  it('does not inflate prominence for repeats in one feed and defaults to 30 results', async () => {
    feeds[WORLD] = rss(...Array.from({ length: 35 }, (_, i) => item(`Story ${i}`, `https://bbc.co.uk/news/${i}`)),
      item('Repeated title', 'https://bbc.co.uk/news/r'), item('Repeated title', 'https://bbc.co.uk/news/s'))
    const out = await getHeadlines('global', MY, NOW)
    expect(out.results).toHaveLength(30)
    expect(out.results[0]?.title).toBe('Story 0')
  })

  it('reports an outage for network, HTTP, invalid XML and oversized responses and retries', async () => {
    request.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(rss(), { status: 503 }))
      .mockResolvedValueOnce(new Response('<html>blocked</html>'))
      .mockResolvedValueOnce(new Response(rss('x'.repeat(1_100_000))))
    expect(await getHeadlines('local', MY, NOW)).toEqual({ failed: true, results: [] })
    expect(await getHeadlines('local', MY, NOW)).toEqual({ failed: false, results: [] })
    expect(request).toHaveBeenCalledTimes(8)
  })

  it('tolerates a partial read even when empty, caching only complete areas for ten minutes', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    feeds[CNA] = 'not RSS'
    expect(await getHeadlines('global', MY, NOW)).toEqual({ failed: false, results: [] })
    feeds[WORLD] = rss(item('Weather', 'https://bbc.co.uk/news/weather'))
    const partial = await getHeadlines('global', MY, NOW)
    expect(partial.failed).toBe(false)
    expect(partial.results).toHaveLength(1)
    feeds[CNA] = rss(item('Trade', 'https://www.channelnewsasia.com/world/trade'))
    expect((await getHeadlines('global', MY, NOW)).results).toHaveLength(2)
    vi.advanceTimersByTime(599_999)
    await getHeadlines('global', MY, NOW)
    await getHeadlines('local', MY, NOW)
    expect(request).toHaveBeenCalledTimes(16)
    vi.advanceTimersByTime(1)
    await getHeadlines('global', MY, NOW)
    expect(request).toHaveBeenCalledTimes(20)
  })
})

it('reads only Malaysia-related Money stories for the market, including ones outside the weekend window', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  const { getMalaysiaMarketNews } = await import('../../server/lib/headlines')
  feeds[MONEY] = rss(
    item('Bursa rises', 'https://www.malaymail.com/news/money/a', '2026-12-15T00:00:00Z'),
    item('Overseas rates', 'https://www.malaymail.com/news/money/b'),
    item('Trade', 'https://www.malaymail.com/news/money/c', undefined, '<dc:subject>Malaysia</dc:subject>'),
    item('Ringgit', 'https://evil.test/d'),
    item('KLCI', 'https://www.malaymail.com/news/money/e', '2026-11-01T00:00:00Z'),
  )
  const got = await getMalaysiaMarketNews(10)
  expect(got.failed).toBe(false)
  expect(got.results.map(r => r.title)).toEqual(['Trade', 'Bursa rises'])
  expect(request.mock.calls.map(([url]) => url)).toEqual([MONEY])
})
