import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_BRIEF_SETTINGS } from '../../types/briefs'
import { createFakeDb } from './support/fake-db'
import { stubNitroCache } from '../fixtures/nitro-cache'

const portfolio = vi.hoisted(() => vi.fn())
const bars = vi.hoisted(() => vi.fn())
const insert = vi.hoisted(() => vi.fn())
vi.mock('../../db/client', () => ({ getDb: () => createFakeDb().db }))
vi.mock('../../server/lib/investment-portfolio', () => ({ getInvestmentPortfolio: portfolio }))
vi.mock('../../server/lib/yahoo', () => ({ getDailyBars: bars }))
vi.mock('../../server/lib/briefs/store', () => ({ insertEvent: insert }))

const start = new Date('2026-03-09T15:30Z')
const holding = {
  status: 'ok', total_market_value_reporting: 2000, total_day_change_pct: -0.25,
  unread_accounts: [], day_change_missing_symbols: [],
  positions: [{
    symbol: 'US.X', qty: 1, quote_time: start.toISOString(), day_change_pct: -5,
    day_change_value: -5, market_value: 95, weight_pct: 4.75,
  }],
}
beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  stubNitroCache()
  vi.useFakeTimers()
  vi.setSystemTime(start)
  bars.mockResolvedValue(Array.from({ length: 61 }, () => ({ time: '2026-03-01', close: 100 })))
  portfolio.mockResolvedValue(holding)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('checks the quote after the broker read and evaluates it again after volatility arrives', async () => {
  const { runEventChecks } = await import('../../server/lib/briefs/events')
  portfolio.mockImplementationOnce(async () => {
    vi.setSystemTime(+start + 3000)
    return { ...holding, positions: [{ ...holding.positions[0], quote_time: new Date(+start + 2000).toISOString() }] }
  })
  await runEventChecks(DEFAULT_BRIEF_SETTINGS, start)
  expect(bars).toHaveBeenCalledOnce()
  expect(insert).toHaveBeenCalledOnce()
})

it('retries a missing volatility estimate on the next poll', async () => {
  const { runEventChecks } = await import('../../server/lib/briefs/events')
  bars.mockResolvedValueOnce([])
  await runEventChecks(DEFAULT_BRIEF_SETTINGS, start)
  expect(insert).not.toHaveBeenCalled()
  vi.setSystemTime(+start + 300_000)
  await runEventChecks(DEFAULT_BRIEF_SETTINGS, new Date())
  expect(bars).toHaveBeenCalledTimes(2)
  expect(insert).toHaveBeenCalledOnce()
})
