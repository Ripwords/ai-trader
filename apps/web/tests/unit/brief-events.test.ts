import { expect, it, vi } from 'vitest'
import { checkEvents, dailyVolatility, newFilings, priceEvents } from '../../server/lib/briefs/events'
import { DEFAULT_BRIEF_SETTINGS } from '../../types/briefs'

const now = new Date('2026-03-09T16:30Z')
const position = {
  symbol: 'US.X', qty: 1, quote_time: '2026-03-09T16:15Z',
  day_change_pct: -5, day_change_value: -5, market_value: 95, weight_pct: 4.75,
}
const portfolio = {
  positions: [position], total_day_change_pct: -0.25, total_market_value_reporting: 2000,
  unread_accounts: [], day_change_missing_symbols: [],
}
const vol = new Map([['US.X', 2.5]])

it('needs both thresholds inclusively, using FX-normalised impact', () => {
  expect(priceEvents(portfolio, vol, now).events).toMatchObject([{ type: 'move', symbol: 'US.X', impactPct: -0.25 }])
  expect(priceEvents(portfolio, new Map([['US.X', 2.51]]), now).events).toEqual([])
  expect(priceEvents({ ...portfolio, positions: [{ ...position, weight_pct: 4.74 }] }, vol, now).events).toEqual([])
})

it.each([null, '', 'bad', '2026-03-09T15:00Z', '2026-03-09T16:35Z'])('rejects unknown, stale or future time %s for both triggers', (quote_time) => {
  const result = priceEvents({ ...portfolio, total_day_change_pct: -2, positions: [{ ...position, quote_time }] }, vol, now)
  expect(result.events).toEqual([])
  expect(result.reasons.join()).toMatch(/time/i)
})

it('requires complete FX and records missing volatility without guessing', () => {
  expect(priceEvents(portfolio, new Map(), now).reasons.join()).toMatch(/volatility/)
  const missing = priceEvents({ ...portfolio, total_market_value_reporting: null, total_day_change_pct: -2 }, vol, now)
  expect(missing.events).toEqual([])
  expect(missing.reasons.join()).toMatch(/FX/)
})

it('detects the portfolio loss at 1.5% and observes the session and lunch break', () => {
  const loss = { ...portfolio, positions: [{ ...position, weight_pct: 100 }], total_day_change_pct: -1.5 }
  expect(priceEvents(loss, vol, now).events).toContainEqual(expect.objectContaining({ type: 'drawdown', symbol: null, reason: expect.stringContaining('1.5%') }))
  const lunch = new Date('2026-03-09T04:15Z')
  const hk = { ...position, symbol: 'HK.X', quote_time: lunch.toISOString() }
  expect(priceEvents({ ...loss, positions: [hk] }, new Map([['HK.X', 2]]), lunch).events).toEqual([])
})

it('uses the last 60 completed returns and sample deviation in percent', () => {
  const prices = Array.from({ length: 61 }, (_, i) => i % 2 ? 110 : 100)
  expect(dailyVolatility(prices.slice(1))).toBeNull()
  expect(dailyVolatility([30, ...prices])).toBeCloseTo((10 + 100 / 11) / 2 * Math.sqrt(60 / 59))
})

it('baselines per symbol and compares accession numbers, including same-day filings', () => {
  const recent = {
    form: ['8-K', '10-K', '10-Q', '6-K', '4', '8-K/A'], accessionNumber: ['a', 'b', 'c', 'd', 'e', 'f'],
    filingDate: Array<string>(6).fill('2026-03-09'),
  }
  expect(newFilings(recent, null)).toEqual([])
  expect(newFilings(recent, []).map(f => f.form)).toEqual(['8-K', '10-K', '10-Q', '6-K'])
  expect(newFilings(recent, ['a', 'c', 'd'])).toEqual([{ form: '10-K', accession: 'b', filingDate: '2026-03-09' }])
})

it('shares a single read and keys events by exchange date', async () => {
  const deps = {
    portfolio: vi.fn(async () => portfolio), volatility: vi.fn(async () => 2.5),
    filings: vi.fn(async () => {}), insert: vi.fn(async () => 'inserted' as const),
  }
  const settings = DEFAULT_BRIEF_SETTINGS
  await checkEvents({ ...settings, enabled: false }, () => now, deps)
  await checkEvents({ ...settings, kinds: { ...settings.kinds, event: false } }, () => now, deps)
  await checkEvents(settings, () => now, deps)
  expect(deps.portfolio).toHaveBeenCalledOnce()
  expect(deps.insert).toHaveBeenCalledWith(expect.objectContaining({
    dueAt: now, slotKey: 'event:US.X:move:2026-03-09', localDate: '2026-03-09',
    trigger: expect.objectContaining({ symbol: 'US.X', reason: expect.stringMatching(/X is down 5.0%.*2.0 times.*0.25%/) }),
  }))
})

it('allows overnight SEC alerts without evaluating a price or reading volatility', async () => {
  const weekend = new Date('2026-03-14T10:00Z')
  const volatility = vi.fn()
  const insert = vi.fn(async () => 'inserted' as const)
  await checkEvents(DEFAULT_BRIEF_SETTINGS, () => weekend, {
    portfolio: async () => ({ ...portfolio, positions: [position, { ...position, symbol: 'HK.Y' }] }),
    volatility,
    filings: async (symbols, emit) => {
      expect(symbols).toEqual(['US.X'])
      await emit({ symbol: 'US.X', type: 'filing', reason: 'X filed a 6-K.', filings: [{ form: '6-K' }] })
    },
    insert,
  })
  expect(volatility).not.toHaveBeenCalled()
  expect(insert).toHaveBeenCalledOnce()
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({ slotKey: 'event:US.X:filing:2026-03-14' }))
})

it('cannot attribute a portfolio loss to closed markets or unknown prices', () => {
  const closed = { ...position, symbol: 'HK.Y', weight_pct: 95.25, day_change_pct: -10 }
  const result = priceEvents({ ...portfolio, positions: [position, closed], total_day_change_pct: -10 }, vol, now)
  expect(result.events.map(e => e.type)).toEqual(['move'])
  const exact = { ...position, weight_pct: 100, market_value: 98.5, day_change_value: -1.5, day_change_pct: -1.5 }
  const threshold = priceEvents({ ...portfolio, positions: [exact], total_day_change_pct: -1.5 }, vol, now)
  expect(threshold.events.map(e => e.type)).toEqual(['drawdown'])
})

it('dates portfolio drawdowns by the active session', async () => {
  const insert = vi.fn(async () => 'inserted' as const)
  await checkEvents(DEFAULT_BRIEF_SETTINGS, () => now, {
    portfolio: async () => ({ ...portfolio, positions: [{ ...position, weight_pct: 100 }], total_day_change_pct: -5 }),
    volatility: async () => null, filings: async () => {}, insert,
  })
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({
    slotKey: 'event:PORTFOLIO:drawdown:2026-03-09', localDate: '2026-03-09', market: null,
  }))
})

it('never rediscovers old filings beyond the retained window', () => {
  const accessionNumber = Array.from({ length: 200 }, (_, i) => String(i))
  const recent = { accessionNumber, form: accessionNumber.map(() => '8-K'), filingDate: accessionNumber.map(() => '2026-03-09') }
  expect(newFilings(recent, accessionNumber.slice(1, 101)).map(f => f.accession)).toEqual(['0'])
})

it('does not claim the filing interval on an unreadable portfolio with no known holdings', async () => {
  const claim = vi.fn(async () => true)
  const deps = {
    portfolio: vi.fn(async () => ({ ...portfolio, positions: [], unread_accounts: ['missing'] })).mockRejectedValueOnce(new Error('offline')),
    volatility: async () => 2, filings: vi.fn(), insert: vi.fn(), claim,
  }
  await expect(checkEvents(DEFAULT_BRIEF_SETTINGS, () => now, deps)).rejects.toThrow('offline')
  await checkEvents(DEFAULT_BRIEF_SETTINGS, () => now, deps)
  expect(claim).not.toHaveBeenCalled()
  expect(deps.filings).not.toHaveBeenCalled()
  await checkEvents(DEFAULT_BRIEF_SETTINGS, () => now, { ...deps, portfolio: async () => portfolio })
  expect(claim).toHaveBeenCalledOnce()
})

it('keeps checking filings on the last known holdings while the broker is down or partly read', async () => {
  const deps = {
    portfolio: vi.fn(async () => ({ ...portfolio, unread_accounts: ['missing'] })).mockRejectedValueOnce(new Error('offline')),
    volatility: vi.fn(async () => 2.5), claim: vi.fn(async () => true), known: vi.fn(async () => ['US.X', 'US.Z']),
    filings: vi.fn(async (_symbols: string[], emit: (event: { type: 'filing', symbol: string, reason: string }) => Promise<void>) => {
      await emit({ type: 'filing', symbol: 'US.Z', reason: 'Z filed 8-K with the SEC.' })
    }),
    insert: vi.fn(async () => 'inserted' as const),
  }
  await expect(checkEvents(DEFAULT_BRIEF_SETTINGS, () => now, deps)).rejects.toThrow('offline')
  expect(deps.filings).toHaveBeenLastCalledWith(['US.X', 'US.Z'], expect.any(Function), false)
  expect(deps.insert).toHaveBeenCalledOnce()
  expect(deps.insert).toHaveBeenCalledWith(expect.objectContaining({ slotKey: 'event:US.Z:filing:2026-03-09' }))
  await checkEvents(DEFAULT_BRIEF_SETTINGS, () => now, deps)
  expect(deps.filings).toHaveBeenLastCalledWith(['US.X', 'US.Z'], expect.any(Function), false)
  await checkEvents(DEFAULT_BRIEF_SETTINGS, () => now, { ...deps, portfolio: async () => portfolio })
  expect(deps.filings).toHaveBeenLastCalledWith(['US.X'], expect.any(Function), true)
})

it('leaves the filing check unclaimed when no holdings are known, and reports the outage first', async () => {
  const claim = vi.fn(async () => true)
  const deps = {
    portfolio: async () => { throw new Error('offline') }, volatility: async () => null,
    claim, filings: vi.fn(), insert: vi.fn(), known: vi.fn(async (): Promise<string[]> => []),
  }
  await expect(checkEvents(DEFAULT_BRIEF_SETTINGS, () => now, deps)).rejects.toThrow('offline')
  deps.known.mockRejectedValueOnce(new Error('database'))
  await expect(checkEvents(DEFAULT_BRIEF_SETTINGS, () => now, deps)).rejects.toThrow('offline')
  expect(claim).not.toHaveBeenCalled()
})
