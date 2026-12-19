import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubNitroCache } from '../fixtures/nitro-cache'

const ofetch = vi.fn()
vi.mock('ofetch', () => ({ ofetch: (...args: unknown[]) => ofetch(...args) }))

let searchWithFallback: typeof import('../../server/lib/search')['searchWithFallback']

beforeEach(async () => {
  vi.resetModules()
  ofetch.mockReset()
  vi.stubEnv('SEARCH_PROVIDER', 'brave')
  vi.stubEnv('BRAVE_API_KEY', 'k')
  vi.stubEnv('TAVILY_API_KEY', '')
  stubNitroCache()
  ;({ searchWithFallback } = await import('../../server/lib/search'))
})

const braveNews = (title: string) => ({ results: [{ title, url: `https://x/${title}`, description: 'd' }] })

describe('searchWithFallback caching', () => {
  it('answers a repeat query from cache without calling the provider again', async () => {
    ofetch.mockResolvedValue(braveNews('a'))
    const first = await searchWithFallback('news', 'NVDA earnings', 5)
    const second = await searchWithFallback('news', 'NVDA earnings', 5)
    expect(second).toEqual(first)
    expect(ofetch).toHaveBeenCalledTimes(1)
  })

  it('keys on kind, query and size', async () => {
    ofetch.mockResolvedValue(braveNews('a'))
    await searchWithFallback('news', 'NVDA earnings', 5)
    await searchWithFallback('web', 'NVDA earnings', 5)
    await searchWithFallback('news', 'NVDA earnings', 8)
    await searchWithFallback('news', 'AMD earnings', 5)
    expect(ofetch).toHaveBeenCalledTimes(4)
  })

  it('does not cache an empty answer or a provider error', async () => {
    ofetch.mockResolvedValueOnce({ results: [] })
    ofetch.mockRejectedValueOnce(new Error('brave 503'))
    ofetch.mockResolvedValue(braveNews('b'))

    expect(await searchWithFallback('news', 'q', 5)).toEqual([])
    await expect(searchWithFallback('news', 'q', 5)).rejects.toThrow('brave 503')
    expect(await searchWithFallback('news', 'q', 5)).toHaveLength(1)
    expect(ofetch).toHaveBeenCalledTimes(3)
  })
})

describe('search provider order', () => {
  it.each([
    ['', 'api.tavily.com', 'api.search.brave.com'],
    ['brave', 'api.search.brave.com', 'api.tavily.com'],
    ['tavily', 'api.tavily.com', 'api.search.brave.com'],
  ])('tries the primary then the backup for SEARCH_PROVIDER="%s"', async (setting, first, second) => {
    vi.stubEnv('SEARCH_PROVIDER', setting)
    vi.stubEnv('TAVILY_API_KEY', 't')
    ofetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(braveNews('backup'))
    expect(await searchWithFallback('news', 'rates', 5)).toMatchObject([{ title: 'backup' }])
    expect(ofetch.mock.calls.map(([url]) => new URL(url).hostname)).toEqual([first, second])
  })
})

it('shows Brave text without its highlight tags and entities', async () => {
  ofetch.mockResolvedValue({ results: [{ title: 'Teak &amp; Thyme', url: 'https://x/a', description: 'Use <strong>cold water</strong> &amp; sugar' }] })
  expect(await searchWithFallback('news', 'cake', 5)).toMatchObject([{ title: 'Teak & Thyme', content: 'Use cold water & sugar' }])
})

describe('Brave pacing', () => {
  afterEach(() => { vi.useRealTimers() })

  it('starts parallel searches at least a second apart, even after one fails', async () => {
    vi.useFakeTimers()
    const starts: number[] = []
    ofetch.mockImplementation(async () => {
      starts.push(Date.now())
      if (starts.length === 1) throw new Error('offline')
      return braveNews('a')
    })
    const all = Promise.allSettled(['a', 'b', 'c'].map(q => searchWithFallback('news', q, 5)))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await all).toEqual([expect.objectContaining({ status: 'rejected' }), expect.objectContaining({ status: 'fulfilled' }), expect.objectContaining({ status: 'fulfilled' })])
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1_000)
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(1_000)
  })

  it('sends nothing for a search whose deadline passed while it waited', async () => {
    vi.useFakeTimers()
    vi.stubEnv('TAVILY_API_KEY', 't')
    const { searchInOrder } = await import('../../server/lib/search')
    ofetch.mockResolvedValue(braveNews('a'))
    const all = Promise.allSettled(['a', 'b'].map(q => searchInOrder(['brave', 'tavily'], q, 5, Date.now() + 500)))
    await vi.advanceTimersByTimeAsync(5_000)
    expect((await all).map(r => r.status)).toEqual(['fulfilled', 'rejected'])
    expect(ofetch).toHaveBeenCalledTimes(1)
  })
})
