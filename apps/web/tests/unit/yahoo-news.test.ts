import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubNitroCache } from '../fixtures/nitro-cache'

const now = new Date('2026-12-20T00:00:00Z')
const day = 86_400_000
const rss = (...items: string[]) => new Response(`<rss><channel>${items.join('')}</channel></rss>`)
const item = (title: string, url: string, age = 0) => `<item>
  <title>${title}</title><link>${url}</link><pubDate>${new Date(+now - age).toUTCString()}</pubDate>
  <description><![CDATA[<p>Revenue &amp; earnings</p>]]></description></item>`
const request = vi.fn()
const search = vi.fn()
let news: typeof import('../../server/lib/yahoo-news')

beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.setSystemTime(now)
  vi.stubEnv('BRAVE_API_KEY', '')
  vi.stubEnv('TAVILY_API_KEY', '')
  stubNitroCache()
  request.mockReset().mockImplementation(async () => rss())
  search.mockReset().mockResolvedValue({ news: [] })
  vi.stubGlobal('fetch', request)
  const { yahooClient } = await import('../../server/lib/yahoo')
  vi.spyOn(yahooClient, 'search').mockImplementation(search)
  news = await import('../../server/lib/yahoo-news')
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('Yahoo Finance news', () => {
  it('keeps one copy of a story carried under two links', async () => {
    request.mockResolvedValueOnce(rss(item('Asian markets mixed', 'https://a.com/1'), item('Asian Markets Mixed', 'https://b.com/2', day)))
    expect(await news.yahooNews('^HSI', 5)).toMatchObject([{ url: 'https://a.com/1' }])
  })

  it('searches for an acronym whose symbol feed is empty', async () => {
    search.mockResolvedValueOnce({ news: [{ title: 'OPEC holds output', link: 'https://a.com/o', providerPublishTime: now }] })
    expect(await news.yahooNews('OPEC', 5)).toMatchObject([{ title: 'OPEC holds output' }])
  })

  it('reads direct publisher links, checks credentials, decodes excerpts and shares a feed across caps and spellings', async () => {
    request.mockResolvedValueOnce(rss(
      item('Older', 'http://paper.test/a', day), item('Newest', 'https://example.com/b?a=1&amp;b=2'),
      item('Unsafe', 'https://user@example.com/'), item('Unsafe', 'ftp://example.com/'),
      item('Too old', 'https://example.com/c', day * 30 + 1000),
    ))
    const { results, failed } = await news.stockNews('HK.00700', 5)
    expect(request.mock.calls[0]![0]).toBe('https://feeds.finance.yahoo.com/rss/2.0/headline?s=0700.HK&region=US&lang=en-US')
    expect(failed).toBe(false)
    expect(results).toEqual([
      { title: 'Newest', url: 'https://example.com/b?a=1&b=2', content: 'Revenue & earnings', published_date: now.toISOString() },
      expect.objectContaining({ title: 'Older', url: 'http://paper.test/a' }),
    ])
    expect(await news.yahooNews('0700.HK', 1)).toEqual(results.slice(0, 1))
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('completes a sparse feed by name, preferring stories naming the company and retaining the RSS excerpt', async () => {
    request.mockResolvedValueOnce(rss(item('10 stocks to buy', 'https://a.com/a'), item('Micron earnings', 'https://a.com/b', day)))
    search.mockResolvedValueOnce({ news: [
      { title: 'Micron earnings', link: 'https://a.com/b', providerPublishTime: new Date(+now - day) },
      { title: 'Chip supply', link: 'https://a.com/c', providerPublishTime: now },
      { title: 'Micron expands', link: 'https://a.com/d', providerPublishTime: (+now - 2 * day) / 1000 },
    ] })
    const { results } = await news.stockNews('US.MU', 3, 'Micron Technology')
    expect(search.mock.calls[0]![0]).toBe('Micron Technology')
    expect(results.map(r => r.title)).toEqual(['Micron earnings', 'Micron expands', '10 stocks to buy'])
    expect(results[0]?.content).toBe('Revenue & earnings')
  })

  it('skips the extra search for a busy feed and selects a named story before applying the limit', async () => {
    request.mockResolvedValueOnce(rss(...Array.from({ length: 10 }, (_, i) => item(`Other ${i}`, `https://a.com/${i}`)),
      item('Nvidia invests', 'https://a.com/nvda', day)))
    expect((await news.stockNews('NVDA', 1, 'Nvidia Corp')).results[0]?.title).toBe('Nvidia invests')
    expect(search).not.toHaveBeenCalled()
  })

  it('rejects invalid links and dates from search, rechecks age on cache hits and retries outages', async () => {
    search.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ news: [
      { title: 'Boundary', link: 'https://a.com/b', providerPublishTime: new Date(+now - 30 * day) },
      { title: 'Old', link: 'https://a.com/o', providerPublishTime: new Date(+now - 31 * day) },
      { title: 'No date', link: 'https://a.com/n' },
      ...['javascript:alert(1)', 'https://user:pass@a.com/', 'bad'].map(link => ({ title: 'Bad', link, providerPublishTime: now })),
    ] })
    await expect(news.yahooNews('Federal Reserve', 5)).rejects.toThrow()
    expect(await news.yahooNews('Federal Reserve', 5)).toEqual([expect.objectContaining({ title: 'Boundary' })])
    vi.advanceTimersByTime(1000)
    expect(await news.yahooNews('Federal Reserve', 10)).toEqual([])
    expect(search).toHaveBeenCalledTimes(2)
    expect(request).not.toHaveBeenCalled()
  })

  it('distinguishes broken RSS from quiet or stale listings and keeps stories when the supplement fails', async () => {
    request.mockResolvedValueOnce(new Response('blocked')).mockResolvedValueOnce(rss(item('Stale', 'https://a.com/s', 31 * day)))
      .mockResolvedValueOnce(rss(item('Recent', 'https://a.com/r')))
    expect(await news.stockNews('MY.1066', 4)).toEqual({ results: [], failed: true })
    expect(await news.stockNews('MY.1066', 4, 'RHB Bank')).toEqual({ results: [], failed: true })
    expect(search.mock.calls[0]![0]).toBe('RHB Bank')
    search.mockRejectedValueOnce(new Error('offline'))
    expect(await news.stockNews('AMD', 5, 'Advanced Micro Devices')).toMatchObject({ results: [{ title: 'Recent' }], failed: true })
    expect(await news.yahooNews('^KLSE', 4)).toEqual([])
  })

  it('shares the stock feed with the risk report and preserves its output shape', async () => {
    request.mockResolvedValueOnce(rss(item('Results', 'https://a.com/a')))
    await news.stockNews('AMD', 10)
    const { getCompanyNews } = await import('../../server/lib/yahoo')
    expect(await getCompanyNews('US.AMD')).toEqual([{ title: 'Results', url: 'https://a.com/a', published_at: now.toISOString(), sentiment: null }])
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('bounds concurrent requests across symbols and topics', async () => {
    let active = 0
    let peak = 0
    async function delay() {
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setTimeout(resolve, 1))
      active--
    }
    request.mockImplementation(async () => { await delay(); return rss() })
    search.mockImplementation(async () => { await delay(); return { news: [] } })
    const pending = Promise.all(Array.from({ length: 20 }, (_, i) => news.yahooNews(i % 2 ? `SYM${i}` : `Topic ${i}`, 5)))
    await vi.advanceTimersByTimeAsync(50)
    await pending
    expect(request).toHaveBeenCalledTimes(10)
    expect(search).toHaveBeenCalledTimes(10)
    expect(peak).toBeLessThanOrEqual(4)
  })
})
