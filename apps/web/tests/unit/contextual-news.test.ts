import { beforeEach, describe, expect, it, vi } from 'vitest'

const searchMock = vi.fn()
vi.mock('../../server/lib/search', () => ({ searchWithFallback: searchMock }))

// Stub the LLM layer so Task 1 only exercises ticker + macro.
const deriveMock = vi.fn()
vi.mock('../../server/lib/contextual-news-angles', () => ({ deriveAngles: deriveMock }))

let getContextualNews: typeof import('../../server/lib/contextual-news')['getContextualNews']

beforeEach(async () => {
  vi.resetModules()
  searchMock.mockReset()
  deriveMock.mockReset()
  deriveMock.mockResolvedValue({ queries: [], failed: false }) // no contextual queries in this task
  ;({ getContextualNews } = await import('../../server/lib/contextual-news'))
})

function news(title: string, url: string) {
  return { title, url, content: title }
}

describe('getContextualNews — ticker + macro', () => {
  it('returns ticker and macro groups from separate searches', async () => {
    searchMock.mockImplementation(async (_kind: string, q: string) => {
      if (q.includes('NVDA')) return [news('nvidia earnings', 'https://a/1')]
      return [news('fed holds rates', 'https://b/1')]
    })

    const res = await getContextualNews({ symbol: 'NVDA', companyName: 'NVIDIA Corp', maxResults: 5 })

    expect(res.ticker.map(r => r.url)).toEqual(['https://a/1'])
    expect(res.macro.length).toBeGreaterThan(0)
    expect(res.contextual).toEqual([])
  })

  it('dedupes across groups, ticker wins', async () => {
    searchMock.mockResolvedValue([news('shared', 'https://dup/1')])
    const res = await getContextualNews({ symbol: 'NVDA', maxResults: 5 })
    const allUrls = [...res.ticker, ...res.macro, ...res.contextual].map(r => r.url)
    expect(allUrls.filter(u => u === 'https://dup/1')).toHaveLength(1)
    expect(res.ticker.map(r => r.url)).toContain('https://dup/1')
  })

  it('caps macro at 4', async () => {
    searchMock.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => news(`m${i}`, `https://m/${i}`)),
    )
    const res = await getContextualNews({ symbol: 'NVDA', maxResults: 5 })
    expect(res.macro.length).toBe(4)
  })

  it('survives a failing search group', async () => {
    searchMock.mockImplementation(async (_k: string, q: string) => {
      if (q.includes('NVDA')) return [news('ok', 'https://a/1')]
      throw new Error('macro provider down')
    })
    const res = await getContextualNews({ symbol: 'NVDA', maxResults: 5 })
    expect(res.ticker).toHaveLength(1)
    expect(res.macro).toEqual([])
    expect(res.error).toContain('macro')
  })

  it.each(['model', 'search', 'rejection'])('keeps ticker and market news inside the brief deadline despite an angle %s outage', async (outage) => {
    vi.useFakeTimers()
    try {
      const ticker = news('Nvidia earnings', 'https://a/1')
      const macro = news('Rates unchanged', 'https://b/1')
      const never = new Promise<never>(() => {})
      searchMock.mockImplementation(async (_kind: string, query: string) =>
        query === 'peers' ? never : [query === 'NVDA' ? ticker : macro])
      if (outage === 'rejection') deriveMock.mockRejectedValue(new Error('unavailable'))
      else deriveMock.mockReturnValue(outage === 'model' ? never : Promise.resolve({ queries: ['peers'], failed: false }))

      const requests = [false, true].map(forBrief => getContextualNews({ symbol: 'NVDA', forBrief }))
      await vi.advanceTimersByTimeAsync(24_999)
      for (const request of requests) {
        expect(await Promise.race([request, 'late'])).toEqual({
          ticker: [ticker], macro: [macro], contextual: [], failed: ['contextual'], error: expect.stringMatching(/angle|sector/),
        })
      }
    }
    finally { vi.useRealTimers() }
  })

  it('sets error when angle derivation fails', async () => {
    searchMock.mockResolvedValue([news('ok', 'https://a/1')])
    deriveMock.mockResolvedValue({ queries: [], failed: true })
    const res = await getContextualNews({ symbol: 'NVDA', maxResults: 5 })
    expect(res.contextual).toEqual([])
    expect(res.error).toContain('angle derivation failed')
  })

  it('omits error when everything succeeds', async () => {
    // Use distinct URLs per query so contextual results are not deduped away
    // (ticker claims 'https://a/1'; contextual angle query 'x' gets 'https://ctx/1').
    searchMock.mockImplementation(async (_k: string, q: string) =>
      [news('ok', q.includes('x') ? 'https://ctx/1' : 'https://a/1')],
    )
    deriveMock.mockResolvedValue({ queries: ['x'], failed: false })
    const res = await getContextualNews({ symbol: 'NVDA', maxResults: 5 })
    expect(res.error).toBeUndefined()
    expect(res.contextual.length).toBeGreaterThan(0)
  })

  it('serves macro from cache within TTL (no repeat provider calls)', async () => {
    searchMock.mockImplementation(async (_k: string, q: string) => {
      if (q.includes('NVDA') || q.includes('TSLA')) return [news('t', 'https://t/1')]
      return [news('macro', `https://m/${Math.random()}`)]
    })

    await getContextualNews({ symbol: 'NVDA', maxResults: 5 })
    const callsAfterFirst = searchMock.mock.calls.filter(c => c[1].includes('Federal Reserve')).length

    await getContextualNews({ symbol: 'TSLA', maxResults: 5 })
    const callsAfterSecond = searchMock.mock.calls.filter(c => c[1].includes('Federal Reserve')).length

    expect(callsAfterFirst).toBe(1)
    expect(callsAfterSecond).toBe(1) // second call reused the cache
  })
})

describe('getContextualNews, narrowed', () => {
  it('skips the model-written sector and peer queries when angles is false', async () => {
    searchMock.mockResolvedValue([news('ok', 'https://a/1')])
    const res = await getContextualNews({ symbol: 'NVDA', angles: false })
    expect(deriveMock).not.toHaveBeenCalled()
    expect(res.contextual).toEqual([])
    expect(res.error).toBeUndefined()
  })

  it('names each failed group, so a caller can say which read is missing', async () => {
    searchMock.mockImplementation(async (_k: string, q: string) => {
      if (q.includes('NVDA')) throw new Error('down')
      return [news('fed', 'https://b/1')]
    })
    const res = await getContextualNews({ symbol: 'NVDA' })
    expect(res.failed).toEqual(['ticker'])
  })
})

describe('getMacroNews', () => {
  it('searches the market asked for, and caches each market on its own', async () => {
    searchMock.mockImplementation(async (_k: string, q: string) => [news(q, `https://m/${encodeURIComponent(q)}`)])
    const { getMacroNews } = await import('../../server/lib/contextual-news')
    const us = await getMacroNews('US')
    const hk = await getMacroNews('HK')
    expect(us.results.map(r => r.title).join(' ')).toContain('Federal Reserve')
    expect(hk.results.map(r => r.title).join(' ')).toContain('Hang Seng')
    const calls = searchMock.mock.calls.length
    await getMacroNews('HK')
    expect(searchMock.mock.calls.length).toBe(calls)
  })

  it('says when only some of its searches answered', async () => {
    searchMock.mockImplementation(async (_k: string, q: string) => {
      if (q.includes('Federal Reserve')) throw new Error('down')
      return [news('stocks', 'https://m/1')]
    })
    const { getMacroNews } = await import('../../server/lib/contextual-news')
    expect(await getMacroNews('US')).toMatchObject({ results: [expect.anything()], failed: false, partial: true })
  })

  it('reports an outage instead of an empty day', async () => {
    searchMock.mockRejectedValue(new Error('down'))
    const { getMacroNews } = await import('../../server/lib/contextual-news')
    expect(await getMacroNews('US')).toEqual({ results: [], failed: true })
  })
})
