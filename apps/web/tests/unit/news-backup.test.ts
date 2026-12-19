import { drizzle } from 'drizzle-orm/pg-proxy'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { stubNitroCache } from '../fixtures/nitro-cache'

const send = vi.fn()
const reserve = vi.fn()
vi.mock('ofetch', () => ({ ofetch: (...args: unknown[]) => send(...args) }))
vi.mock('../../db/client', () => ({ getDb: () => drizzle(reserve) }))
const request = vi.fn()
let news: typeof import('../../server/lib/yahoo-news')
const empty = '<rss><channel></channel></rss>'
const hit = { title: 'Micron results', url: 'https://paper.test/a', description: 'Higher sales' }
const brave = 'https://api.search.brave.com/res/v1/news/search'
const tavily = 'https://api.tavily.com/search'

beforeEach(async () => {
  vi.resetModules()
  stubNitroCache()
  vi.stubEnv('SEARCH_PROVIDER', 'tavily')
  vi.stubEnv('BRAVE_API_KEY', 'brave-key')
  vi.stubEnv('TAVILY_API_KEY', 'tavily-key')
  reserve.mockReset().mockResolvedValue({ rows: [['news_backup']] })
  send.mockReset().mockResolvedValue({ results: [hit] })
  request.mockReset().mockImplementation(async () => new Response(empty))
  vi.stubGlobal('fetch', request)
  const { yahooClient } = await import('../../server/lib/yahoo')
  vi.spyOn(yahooClient, 'search').mockResolvedValue({ news: [] })
  news = await import('../../server/lib/yahoo-news')
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('backs up a quiet stock by company and symbol, sharing across limits and spellings', async () => {
  const a = await news.stockNews('US.MU', 1, 'Micron Technology')
  expect(a).toMatchObject({ failed: false, results: [{ title: hit.title, content: hit.description }] })
  expect(await news.stockNews('MU', 10, 'Micron Technology')).toEqual(a)
  expect(reserve).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledWith(brave, expect.objectContaining({ query: expect.objectContaining({ q: 'Micron Technology MU' }) }))
})

it('keeps empty peer, sector, market and Malaysia answers without spending', async () => {
  for (const q of ['AMD', 'memory chips', '^GSPC']) expect(await news.yahooNews(q, 4)).toEqual([])
  const { getMalaysiaMarketNews } = await import('../../server/lib/headlines')
  expect(await getMalaysiaMarketNews(5)).toEqual({ results: [], failed: false })
  expect(reserve).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

it('backs up an outage on Yahoo or Malay Mail and skips the provider without a key', async () => {
  vi.stubEnv('BRAVE_API_KEY', '')
  request.mockRejectedValue(new Error('outage'))
  send.mockResolvedValue({ results: [{ ...hit, content: 'Sales' }] })
  expect(await news.yahooNews('AMD', 4)).toMatchObject([{ title: hit.title }])
  const { getMalaysiaMarketNews } = await import('../../server/lib/headlines')
  expect(await getMalaysiaMarketNews(5)).toMatchObject({ failed: false, results: [{ title: hit.title }] })
  expect(send.mock.calls.map(c => c[0])).toEqual([tavily, tavily])
})

it('tries Brave first on a topic outage, then Tavily, and caches an empty answer', async () => {
  const { yahooClient } = await import('../../server/lib/yahoo')
  vi.mocked(yahooClient.search).mockRejectedValue(new Error('down'))
  send.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ results: [] })
  expect(await news.yahooNews('Federal Reserve', 5)).toEqual([])
  expect(await news.yahooNews('Federal Reserve', 10)).toEqual([])
  expect(send.mock.calls.map(c => c[0])).toEqual([brave, tavily])
  expect(reserve).toHaveBeenCalledTimes(1)
})

it('reports a gap if both fail, or if the counter is unavailable', async () => {
  send.mockRejectedValue(new Error('offline'))
  expect(await news.stockNews('MU', 1)).toEqual({ results: [], failed: true })
  reserve.mockRejectedValue(new Error('offline'))
  expect(await news.stockNews('AMD', 1)).toEqual({ results: [], failed: true })
  expect(send.mock.calls.map(c => c[0])).toEqual([brave, tavily])
})

it('reserves the last slot atomically across parallel calls and rolls over at Malaysia midnight', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-20T15:59:59Z'))
  let used = 29
  reserve.mockImplementation(async (_sql: string, params: unknown[]) => {
    if (JSON.stringify(params).includes('2026-12-21')) used = 0
    return { rows: used++ < 30 ? [['news_backup']] : [] }
  })
  const batch = await Promise.all(['MU', 'AMD', 'NVDA'].map(s => news.stockNews(s, 10)))
  expect(batch.filter(r => r.failed)).toHaveLength(2)
  expect(send).toHaveBeenCalledTimes(1)
  const [sql, params] = reserve.mock.calls[0]!
  expect(sql).toMatch(/on conflict.*do update.*where.*<.*returning/is)
  expect(params).toContain(30)
  expect(JSON.stringify(params)).toContain('2026-12-20')
  vi.advanceTimersByTime(1000)
  const tomorrow = news.stockNews('MSFT', 1)
  await vi.advanceTimersByTimeAsync(2000)
  expect((await tomorrow).failed).toBe(false)
  expect(send).toHaveBeenCalledTimes(2)
})

it('bounds a stalled backup inside the peer lookup budget', async () => {
  vi.useFakeTimers()
  request.mockRejectedValue(new Error('outage'))
  send.mockReturnValue(new Promise(() => {}))
  const pending = expect(news.yahooNews('AMD', 4, 10_000)).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(10_000)
  await pending
})

it('uses backup for stale stock feeds and ignores stale backup stories, including relative dates', async () => {
  request.mockImplementation(async () => new Response(`<rss><channel><item>
    <title>Old</title><link>https://paper.test/old</link><pubDate>Sat, 01 Jan 2022 00:00:00 GMT</pubDate>
  </item></channel></rss>`))
  send.mockResolvedValue({ results: [
    { ...hit, url: 'https://paper.test/old', age: '5 weeks ago' },
    { ...hit, url: 'https://paper.test/past', page_age: '2022-01-01' },
    { ...hit, age: '5 hours ago' },
  ] })
  expect((await news.stockNews('1066.KL', 5)).results.map(r => r.url)).toEqual([hit.url])
  request.mockRejectedValue(new Error('outage'))
  const { getMalaysiaMarketNews } = await import('../../server/lib/headlines')
  expect((await getMalaysiaMarketNews(5)).results.map(r => r.url)).toEqual([hit.url])
})

it('does not start another paid provider after the peer deadline', async () => {
  vi.useFakeTimers()
  request.mockRejectedValue(new Error('outage'))
  send.mockImplementationOnce(() => new Promise((_, reject) => {
    setTimeout(() => reject(new Error('late')), 11_000)
  }))
  const pending = expect(news.yahooNews('AMD', 4, 10_000)).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(12_000)
  await pending
  expect(send.mock.calls.map(c => c[0])).toEqual([brave])
})
