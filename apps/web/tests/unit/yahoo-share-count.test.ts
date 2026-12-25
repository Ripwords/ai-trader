import { beforeEach, describe, expect, it, vi } from 'vitest'

const quoteSummary = vi.fn()
const quote = vi.fn()
const fundamentalsTimeSeries = vi.fn()

vi.mock('yahoo-finance2', () => ({
  default: class {
    quoteSummary = (...args: unknown[]) => quoteSummary(...args)
    quote = (...args: unknown[]) => quote(...args)
    fundamentalsTimeSeries = (...args: unknown[]) => fundamentalsTimeSeries(...args)
  },
}))
vi.mock('../../server/lib/sec-edgar', () => ({ getSecQuarterlyOperatingIncome: vi.fn() }))

interface Case {
  symbol: string
  marketCap?: number
  price?: number
  shares?: number
  implied?: number
  pb?: number
  totalDebt?: number
  debtToEquity?: number
  currency?: string
  financialCurrency?: string
}

function summary(c: Case) {
  return {
    summaryDetail: { marketCap: c.marketCap, beta: 1 },
    defaultKeyStatistics: { sharesOutstanding: c.shares, impliedSharesOutstanding: c.implied, priceToBook: c.pb },
    financialData: { financialCurrency: c.financialCurrency ?? 'USD', totalDebt: c.totalDebt, debtToEquity: c.debtToEquity },
    price: { symbol: c.symbol, currency: c.currency ?? 'USD', regularMarketPrice: c.price },
    assetProfile: {},
  }
}

async function metrics(c: Case) {
  quoteSummary.mockResolvedValue(summary(c))
  const { getFinancialMetrics } = await import('../../server/lib/yahoo')
  return getFinancialMetrics(`US.${c.symbol}`)
}

beforeEach(() => {
  vi.resetModules()
  quoteSummary.mockReset()
  quote.mockReset().mockResolvedValue({ regularMarketPrice: 1 })
  fundamentalsTimeSeries.mockReset().mockResolvedValue([])
  vi.stubGlobal('defineCachedFunction', (fn: unknown) => fn)
})

describe('getFinancialMetrics shares outstanding', () => {
  it('counts every share class, not only the listed one', async () => {
    // Alphabet: sharesOutstanding is class C alone.
    const m = await metrics({ symbol: 'GOOG', marketCap: 1200, price: 100, shares: 5.6, implied: 12 })
    expect(m.shares_outstanding).toBeCloseTo(12, 6)
  })

  it('falls back to the implied count, then the listed count', async () => {
    expect((await metrics({ symbol: 'GOOG', shares: 5.6, implied: 12 })).shares_outstanding).toBe(12)
    expect((await metrics({ symbol: 'GOOG', shares: 5.6 })).shares_outstanding).toBe(5.6)
  })
})

describe('getFinancialMetrics price/book', () => {
  it("replaces Yahoo's ratio when it mixes currencies", async () => {
    // TSMC: USD market cap, TWD book value. Yahoo says 66.87.
    quote.mockResolvedValue({ regularMarketPrice: 32 })
    const m = await metrics({ symbol: 'TSM', marketCap: 1000, price: 200, pb: 66.87, totalDebt: 800, debtToEquity: 20, currency: 'USD', financialCurrency: 'TWD' })
    expect(m.pb_ratio).toBeCloseTo(1000 * 32 / 4000, 6)
  })

  it("replaces Yahoo's ratio when it mixes share classes in one currency", async () => {
    // Berkshire: class B price over class A book value.
    expect((await metrics({ symbol: 'BRK-B', marketCap: 1000, price: 5, pb: 0.0011, totalDebt: 120, debtToEquity: 20 })).pb_ratio).toBeCloseTo(1000 / 600, 6)
  })

  it("keeps Yahoo's ratio when the check agrees", async () => {
    expect((await metrics({ symbol: 'V', marketCap: 1000, price: 5, pb: 1.7, totalDebt: 120, debtToEquity: 20 })).pb_ratio).toBe(1.7)
  })

  it('checks a cross-listed bank against its filed equity', async () => {
    // HSBC in New York: no debt/equity from Yahoo, and a P/B of 6.19 against 1.36.
    fundamentalsTimeSeries.mockResolvedValue([{ date: new Date('2026-03-31'), stockholdersEquity: 200 }])
    quote.mockResolvedValue({ regularMarketPrice: 2 })
    const m = await metrics({ symbol: 'HSBC', marketCap: 136, price: 5, pb: 6.19, currency: 'USD', financialCurrency: 'EUR' })
    expect(m.pb_ratio).toBeCloseTo(1.36, 6)
  })

  it('checks a depositary receipt whose statements are in the same currency', async () => {
    fundamentalsTimeSeries.mockResolvedValue([{ date: new Date('2026-03-31'), stockholdersEquity: 200 }])
    expect((await metrics({ symbol: 'HSBC', marketCap: 272, price: 5, pb: 6.19 })).pb_ratio).toBeCloseTo(1.36, 6)
  })

  it('states no ratio for a cross-listed company whose figure cannot be checked', async () => {
    quote.mockRejectedValue(new Error('ETIMEDOUT'))
    const m = await metrics({ symbol: 'TSM', marketCap: 1000, price: 200, pb: 66.87, totalDebt: 800, debtToEquity: 20, currency: 'USD', financialCurrency: 'TWD' })
    expect(m.pb_ratio).toBeNull()
  })
})
