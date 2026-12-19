import { beforeEach, describe, expect, it, vi } from 'vitest'

const searchMock = vi.fn()
vi.mock('../../server/lib/yahoo-news', () => ({
  yahooNews: (query: string) => searchMock(query),
  stockNews: async (symbol: string) => ({ results: await searchMock(symbol), failed: false }),
}))

const deriveMock = vi.fn()
vi.mock('../../server/lib/contextual-news-angles', () => ({ deriveAngles: deriveMock }))

let getContextualNews: typeof import('../../server/lib/contextual-news')['getContextualNews']

beforeEach(async () => {
  vi.resetModules()
  searchMock.mockReset()
  deriveMock.mockReset()
  deriveMock.mockResolvedValue({ queries: [], failed: false })
  ;({ getContextualNews } = await import('../../server/lib/contextual-news'))
})

function news(title: string, url: string) {
  return { title, url, content: title }
}

describe('getContextualNews — ticker + macro', () => {
  it('returns ticker and macro groups from separate searches', async () => {
    searchMock.mockImplementation(async (q: string) => {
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
    searchMock.mockImplementation(async (q: string) => {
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
      searchMock.mockImplementation(async (query: string) =>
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
    searchMock.mockImplementation(async (q: string) =>
      [news('ok', q.includes('x') ? 'https://ctx/1' : 'https://a/1')],
    )
    deriveMock.mockResolvedValue({ queries: ['x'], failed: false })
    const res = await getContextualNews({ symbol: 'NVDA', maxResults: 5 })
    expect(res.error).toBeUndefined()
    expect(res.contextual.length).toBeGreaterThan(0)
  })

  it('uses the listing market for stock context', async () => {
    searchMock.mockResolvedValue([])
    await getContextualNews({ symbol: '0700.HK' })
    expect(searchMock.mock.calls.flat()).toEqual(['0700.HK', '^HSI', 'Hang Seng'])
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
    searchMock.mockImplementation(async (q: string) => {
      if (q.includes('NVDA')) throw new Error('down')
      return [news('fed', 'https://b/1')]
    })
    const res = await getContextualNews({ symbol: 'NVDA' })
    expect(res.failed).toEqual(['ticker'])
  })
})

describe('getMacroNews', () => {
  it.each([
    ['US', ['stock market today', 'Treasury yields', 'Federal Reserve', 'inflation data']],
    ['HK', ['^HSI', 'Hang Seng']],
    ['JP', ['^N225', 'Bank of Japan']],
    ['CN', ['000001.SS', 'China stocks']],
    ['SG', ['Singapore stocks']],
  ] as const)('uses the %s sources and accepts an empty day', async (market, queries) => {
    searchMock.mockResolvedValue([])
    const { getMacroNews } = await import('../../server/lib/contextual-news')
    expect(await getMacroNews(market)).toEqual({ results: [], failed: false })
    expect(searchMock.mock.calls.flat()).toEqual(queries)
  })

  it('uses only Malaysian Money headlines for Malaysia', async () => {
    const headlines = await import('../../server/lib/headlines')
    const got = { results: [news('Ringgit gains', 'https://malaymail.com/a')], failed: false }
    vi.spyOn(headlines, 'getMalaysiaMarketNews').mockResolvedValue(got)
    const { getMacroNews } = await import('../../server/lib/contextual-news')
    expect(await getMacroNews('MY')).toEqual(got)
    expect(searchMock).not.toHaveBeenCalled()
  })

  it('says when only some of its searches answered', async () => {
    searchMock.mockImplementation(async (q: string) => {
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
