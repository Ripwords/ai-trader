import { stubNitroCache } from '../fixtures/nitro-cache'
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

// Yahoo's priceToSalesTrailing12Months divides the market cap in the trading
// currency by revenue in the reporting currency. HSBC: 2.32T HKD / 67.44B USD.
const summary = (symbol: string, currency: string, financialCurrency: string, ps: number) => ({
  summaryDetail: { marketCap: 2.32e12, priceToSalesTrailing12Months: ps, beta: 1 },
  defaultKeyStatistics: { priceToBook: 1.7 },
  financialData: { financialCurrency },
  price: { symbol, currency },
  assetProfile: { sector: 'Financial Services', industry: 'Banks - Diversified' },
})

beforeEach(() => {
  vi.resetModules()
  quoteSummary.mockReset()
  quote.mockReset().mockResolvedValue({ regularMarketPrice: 0.1275 })
  // 2.32T HKD over 174B USD of equity: a P/B of 1.7 in one currency.
  fundamentalsTimeSeries.mockReset().mockResolvedValue([{ date: new Date('2026-03-31'), stockholdersEquity: 174e9 }])
  vi.stubGlobal('defineCachedFunction', (fn: unknown) => fn)
})

describe('getFinancialMetrics price/sales', () => {
  it('puts the market cap in the reporting currency when the quote trades in another', async () => {
    quoteSummary.mockResolvedValue(summary('0005.HK', 'HKD', 'USD', 34.406567))
    const { getFinancialMetrics } = await import('../../server/lib/yahoo')
    const m = await getFinancialMetrics('HK.00005')
    expect(quote).toHaveBeenCalledWith('HKDUSD=X')
    expect(m.ps_ratio).toBeCloseTo(34.406567 * 0.1275, 6)
    expect(m.pb_ratio).toBe(1.7)
  })

  it('drops the ratio rather than report a mixed-currency one when no FX rate exists', async () => {
    quoteSummary.mockResolvedValue(summary('0005.HK', 'HKD', 'USD', 34.4))
    quote.mockRejectedValue(new Error('ETIMEDOUT'))
    const { getFinancialMetrics } = await import('../../server/lib/yahoo')
    expect((await getFinancialMetrics('HK.00005')).ps_ratio).toBeNull()
  })

  it("keeps Yahoo's ratio when both are in one currency", async () => {
    quoteSummary.mockResolvedValue(summary('AAPL', 'USD', 'USD', 10.77))
    const { getFinancialMetrics } = await import('../../server/lib/yahoo')
    expect((await getFinancialMetrics('US.AAPL')).ps_ratio).toBe(10.77)
    expect(quote).not.toHaveBeenCalled()
  })
})

describe('getFinancialMetrics for a brief', () => {
  it('accepts a lowercase ticker when Yahoo returns it in uppercase', async () => {
    quoteSummary.mockResolvedValue(summary('NVDA', 'USD', 'USD', 10))
    const { getFinancialMetrics } = await import('../../server/lib/yahoo')
    expect((await getFinancialMetrics('nvda')).ps_ratio).toBe(10)
  })

  it.each(['MSFT', 'NVDA.L', undefined])('discards figures when Yahoo returns %s for NVDA', async (symbol) => {
    stubNitroCache()
    quoteSummary.mockResolvedValueOnce({ ...summary('SPY', 'USD', 'USD', 10), price: { symbol, quoteType: 'EQUITY' } })
    const { getFinancialMetrics } = await import('../../server/lib/yahoo')
    expect(await getFinancialMetrics('US.NVDA')).toMatchObject({ market_cap: null, quote_type: null })
    quoteSummary.mockResolvedValue(summary('NVDA', 'USD', 'USD', 10))
    expect((await getFinancialMetrics('US.NVDA')).ps_ratio).toBe(10)
  })

  it('recognises the Yahoo spelling of a share class', async () => {
    quoteSummary.mockResolvedValue({ ...summary('SPY', 'USD', 'USD', 10), price: { symbol: 'BRK-B', quoteType: 'EQUITY' } })
    const { getFinancialMetrics } = await import('../../server/lib/yahoo')
    expect((await getFinancialMetrics('US.BRK.B')).quote_type).toBe('EQUITY')
  })

  it('carries the forward P/E, the year\'s range and whether it is a fund', async () => {
    const s = summary('SPY', 'USD', 'USD', 10)
    quoteSummary.mockResolvedValue({ ...s, summaryDetail: { ...s.summaryDetail, forwardPE: 24, fiftyTwoWeekLow: 70, fiftyTwoWeekHigh: 120 }, price: { ...s.price, quoteType: 'ETF' } })
    const { getFinancialMetrics } = await import('../../server/lib/yahoo')
    expect(await getFinancialMetrics('US.SPY')).toMatchObject({ forward_pe: 24, fifty_two_week_low: 70, fifty_two_week_high: 120, quote_type: 'ETF' })
  })
})

describe('getFinancialMetrics industry', () => {
  it('carries the industry so the valuation can tell a bank from an operating company', async () => {
    quoteSummary.mockResolvedValue(summary('JPM', 'USD', 'USD', 4.7))
    const { getFinancialMetrics } = await import('../../server/lib/yahoo')
    const m = await getFinancialMetrics('US.JPM')
    expect(m.industry).toBe('Banks - Diversified')
    expect(quoteSummary).toHaveBeenCalledWith('JPM', expect.objectContaining({ modules: expect.arrayContaining(['assetProfile']) }))
  })
})
