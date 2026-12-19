import { beforeEach, describe, expect, it, vi } from 'vitest'

const quote = vi.fn()
const quoteSummary = vi.fn()

vi.mock('yahoo-finance2', () => ({
  default: class {
    quoteSummary = quoteSummary
    quote = (...args: unknown[]) => quote(...args)
  },
}))

beforeEach(() => {
  vi.resetModules()
  quote.mockReset()
  vi.stubGlobal('defineCachedFunction', (fn: unknown) => fn)
})

describe('getYahooQuote', () => {
  it('maps the moomoo symbol and returns changeRate as a decimal, like moomoo', async () => {
    quote.mockResolvedValue({
      symbol: '1066.KL',
      longName: 'RHB Bank Berhad',
      regularMarketPrice: 7.2,
      regularMarketPreviousClose: 7.08,
      regularMarketChangePercent: 1.69,
      regularMarketTime: new Date('2026-10-17T09:00:00.000Z'),
      currency: 'MYR',
    })
    const { getYahooQuote } = await import('../../server/lib/yahoo')

    const q = await getYahooQuote('MY.1066')

    expect(quote).toHaveBeenCalledWith('1066.KL')
    expect(q).toMatchObject({ name: 'RHB Bank Berhad', lastPrice: 7.2, prevClosePrice: 7.08, updateTime: '2026-10-17T09:00:00.000Z', currency: 'MYR' })
    expect(q?.changeRate).toBeCloseTo(0.0169, 6)
  })

  it('accepts a lowercase ticker when Yahoo returns it in uppercase', async () => {
    quote.mockResolvedValue({ symbol: 'NVDA', regularMarketPrice: 100 })
    const { getYahooQuote } = await import('../../server/lib/yahoo')
    expect((await getYahooQuote('nvda'))?.lastPrice).toBe(100)
  })

  it.each(['MSFT', 'NVDA.L', undefined])('rejects a fallback price with identity %s for NVDA', async (symbol) => {
    quote.mockResolvedValue({ symbol, regularMarketPrice: 100 })
    const { getYahooQuote } = await import('../../server/lib/yahoo')
    expect(await getYahooQuote('US.NVDA')).toBeNull()
  })

  it('returns null when Yahoo has no price', async () => {
    quote.mockResolvedValue({ longName: 'Nothing' })
    const { getYahooQuote } = await import('../../server/lib/yahoo')
    expect(await getYahooQuote('MY.9999')).toBeNull()
  })
})

describe('getInsiderTrades', () => {
  it('distinguishes an unavailable feed from a successful empty read', async () => {
    quoteSummary.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ insiderTransactions: { transactions: [] } })
    const { getInsiderTrades } = await import('../../server/lib/yahoo')

    expect(await getInsiderTrades('US.NVDA')).toBeNull()
    expect(await getInsiderTrades('US.NVDA')).toBeNull()
    expect(await getInsiderTrades('US.NVDA')).toEqual([])
  })
})
