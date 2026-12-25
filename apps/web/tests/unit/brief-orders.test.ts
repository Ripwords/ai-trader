import { expect, it, vi } from 'vitest'
import { latestReason, decideOrders, processOrders, boardLot, brokerPrice, confirmedPrice, orderExpired, reservedCash, type OrderFacts } from '../../server/lib/briefs/orders'

const now = new Date('2026-03-09T16:30Z')
const buy = { briefId: 'brief', decisionId: 'decision', id: 'c', symbol: 'US.X', action: 'buy' as const, reason: 'growth', confidence: 75 }
const sell = { ...buy, action: 'sell' as const }
const facts: OrderFacts = {
  call: buy, locked: false, working: false, pending: false, accId: 'target', trdEnv: 'REAL',
  held: 1050, lot: 100, price: 10, fx: 2, cash: 2750, sellable: 1050, planned: 500,
}

it('uses the newest reason for the same symbol and action, falling back to the recorded call', () => {
  const unrelated = [{ ...sell, reason: 'sell instead' }, { ...buy, symbol: 'US.Y', reason: 'different stock' }]
  expect(latestReason(buy, [unrelated, [{ ...buy, reason: 'corrected' }], [buy]])).toBe('corrected')
  expect(latestReason(buy, [null, unrelated, []])).toBe('growth')
  expect(buy.reason).toBe('growth')
})

it('never sells locked shares or more than the target holds, rounding down to lots', () => {
  const sale = { ...facts, call: sell }
  expect(decideOrders([{ ...sale, locked: true }]).skipped[0]?.reason).toMatch(/locked/)
  expect(decideOrders([{ ...sale, held: 0 }]).proposals).toEqual([])
  expect(decideOrders([sale]).proposals[0]?.input).toMatchObject({ qty: 1000, decisionId: 'decision', side: 'SELL', accId: 'target' })
  expect(decideOrders([{ ...sale, call: { ...sell, action: 'trim' } }]).proposals[0]?.input.qty).toBe(300)
})

it('caps the plan by the broker cash limit in trading currency, sharing it across calls', () => {
  const cash = 2750
  const other = { ...facts, call: { ...buy, id: '2', symbol: 'US.Y', confidence: 60 } }
  const result = decideOrders([other, { ...facts, cash }])
  expect(result.proposals).toHaveLength(1)
  expect(result.proposals[0]?.input).toMatchObject({ source: 'brief', decisionId: 'decision', trdEnv: 'REAL', qty: 200, symbol: buy.symbol })
  expect(decideOrders([{ ...facts, planned: 100 }]).proposals[0]?.input.qty).toBe(100)
})

it.each(['lot', 'price', 'cash', 'fx', 'planned', 'accId'] as const)('skips when %s is missing', key => {
  const result = decideOrders([{ ...facts, [key]: null }])
  expect(result.proposals).toEqual([])
  expect(result.skipped[0]?.reason).toBeTruthy()
})

it.each(['sell', 'trim'] as const)('caps %s at the sellable quantity before rounding', action => {
  const sale = { ...facts, call: { ...sell, action }, sellable: 215 }
  expect(decideOrders([sale]).proposals[0]?.input.qty).toBe(200)
  expect(decideOrders([{ ...sale, sellable: 0 }]).proposals).toEqual([])
})

it('reserves only outstanding buys on this account in the trading currency, including unassigned paper buys', () => {
  const order = { symbol: 'US.A', side: 'BUY', accId: 'target', trdEnv: 'SIMULATE', qty: 20, price: 5 }
  expect(reservedCash({ ...order, symbol: buy.symbol }, [
    order, { ...order, qty: 12, accId: null }, { ...order, side: 'SELL' }, { ...order, symbol: 'HK.00700' },
    { ...order, accId: 'other' }, { ...order, trdEnv: 'REAL' },
  ])).toBe(160)
  expect(reservedCash(order, [{ ...order, price: null }])).toBe(Infinity)
})

it('takes fresh broker prices during a session and only the most recent close outside it', () => {
  const snap = { lastPrice: 10, prevClosePrice: 9, quoteTime: '2026-03-09T16:10Z' }
  const price = (quoteTime: string | null, at = now) => brokerPrice('US.X', { ...snap, quoteTime }, at)
  expect(price(snap.quoteTime)).toBe(10)
  for (const time of [null, '2026-03-09T16:09Z', '2026-03-09T16:29', '2026-03-09T16:31Z']) expect(price(time)).toBeNull()
  const weekend = new Date('2026-03-08T14:00Z')
  expect(price('2026-03-06T21:00Z', weekend)).toBe(10)
  expect(price('2026-03-06T20:50Z', weekend)).toBe(10)
  expect(price('2026-03-07T21:00Z', weekend)).toBeNull()
  expect(price('2026-03-05T21:00Z', weekend)).toBeNull()
  expect(price('2026-03-06T19:00Z', weekend)).toBeNull()
  expect(price(null, weekend)).toBeNull()
})

it('accepts Hong Kong auction quotes and the last ten minutes before close or lunch', () => {
  const price = (stamp: string, at = '16:20') => brokerPrice('HK.00700', {
    lastPrice: 12, prevClosePrice: 9, quoteTime: `2026-03-09T${stamp}+08:00`,
  }, new Date(`2026-03-09T${at}+08:00`))
  expect(price('16:09')).toBe(12)
  expect(price('16:21')).toBeNull()
  expect(price('15:50')).toBe(12)
  expect(price('15:49:59')).toBeNull()
  expect(price('11:50', '12:15')).toBe(12)
  expect(price('11:49:59', '12:15')).toBeNull()
})

it('isolates a bad proposal, retaining only temporary failures for retry', async () => {
  const queue = vi.fn().mockRejectedValueOnce({ statusCode: 422 }).mockRejectedValueOnce({ status: 503 }).mockResolvedValue(undefined)
  const calls = ['A', 'B', 'C'].map((id) => ({
    ...facts, planned: 100, cash: 10000, call: { ...buy, id, symbol: 'US.' + id },
  }))
  const skipped = await processOrders(calls, { queue })
  expect(queue).toHaveBeenCalledTimes(3)
  expect(skipped.filter(s => !s.retry).map(s => s.call.id)).toEqual(['A'])
})

it.each(['HK.00700', 'SG.D05', 'JP.7203', 'SH.600519', 'SZ.000001'])('requires the broker lot for %s', symbol => {
  expect(boardLot(symbol, 200)).toBe(200)
  expect(boardLot(symbol, null)).toBeNull()
})

it('rejects delayed intraday prints after the close and uses the latest session close', () => {
  const after = new Date('2026-03-09T20:04Z')
  const price = (quoteTime: string) => brokerPrice('US.X', { lastPrice: 12, prevClosePrice: 9, quoteTime }, after)
  expect(price('2026-03-09T19:45Z')).toBeNull()
  expect(price('2026-03-09T20:00Z')).toBe(12)
})

it('allows an exactly affordable board lot and rejects even a tiny shortfall', () => {
  const exact = { ...facts, price: 1.36, lot: 100, cash: 136, planned: 100 }
  expect(decideOrders([exact]).proposals[0]?.input.qty).toBe(100)
  expect(decideOrders([{ ...exact, cash: 135.99999999999997 }]).proposals).toEqual([])
  expect(decideOrders([{ ...exact, reserved: 0.0000001 }]).proposals).toEqual([])
  expect(decideOrders([{ ...exact, price: 0.29, cash: 28.999999 }]).proposals).toEqual([])
})

it('keeps a lot exactly affordable after a reservation and another purchase', () => {
  const cheap = { ...facts, price: 0.1, lot: 1, cash: 0.4, reserved: 0.1, planned: 2 }
  expect(decideOrders([cheap, { ...cheap, call: { ...buy, symbol: 'US.Y' } }]).proposals.map(p => p.input.qty)).toEqual([2, 1])
})

const confirmed = (symbol: string, quoteTime: string, at: string, index: string | null, second = { price: 50.2, at: quoteTime }) =>
  confirmedPrice(symbol, { lastPrice: 50, prevClosePrice: 49, quoteTime }, new Date(at), {
    index: index ? new Date(index) : null, price: second.price, at: new Date(second.at),
  })

it('takes the last real close after an early close or on a weekday holiday when a second source agrees', () => {
  const christmasEve = '2026-12-24T13:00:00-05:00'
  expect(confirmed('US.X', christmasEve, '2026-12-24T17:15:00-05:00', christmasEve)).toBe(50)
  expect(confirmed('US.X', christmasEve, '2026-12-25T17:15:00-05:00', christmasEve)).toBe(50)
  expect(confirmed('US.X', christmasEve, '2026-12-27T20:00:00-05:00', christmasEve)).toBe(50)
})

it('takes a thinly traded stock’s last trade of the session once the market has shut', () => {
  const [traded, close] = ['2026-12-23T15:10:00+08:00', '2026-12-23T17:00:00+08:00']
  expect(confirmed('MY.1155', traded, '2026-12-23T18:00:00+08:00', close)).toBe(50)
  // Delayed feeds may still be catching up just after the close.
  expect(confirmed('MY.1155', traded, '2026-12-23T17:10:00+08:00', close)).toBeNull()
})

it('refuses an out-of-hours price that could be stale', () => {
  const [wed, thu] = ['2026-12-23T16:00:00-05:00', '2026-12-24T13:00:00-05:00']
  const evening = '2026-12-24T18:00:00-05:00'
  // The market has traded since this quote.
  expect(confirmed('US.X', wed, evening, thu)).toBeNull()
  expect(confirmed('US.X', thu, evening, thu, { price: 50, at: wed })).toBeNull()
  // The second source disagrees, or there is none for the market.
  expect(confirmed('US.X', thu, evening, thu, { price: 51, at: thu })).toBeNull()
  expect(confirmed('US.X', thu, evening, null)).toBeNull()
  // During trading hours only a fresh quote will do.
  expect(confirmed('US.X', wed, '2026-12-24T11:00:00-05:00', wed)).toBeNull()
  expect(confirmed('US.X', '2026-12-24T13:00:00', evening, thu)).toBeNull()
})

it('keeps a call until a whole session has passed, however long the market was shut', () => {
  const sessions = ['2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29']
  const expired = (made: string, at: string, days = sessions) => orderExpired('US.X', new Date(made), new Date(at), days)
  const afterEarlyClose = '2026-12-24T17:00:00-05:00'
  expect(expired(afterEarlyClose, '2026-12-28T15:59:00-05:00')).toBe(false)
  expect(expired(afterEarlyClose, '2026-12-28T16:00:00-05:00')).toBe(true)
  // A session already under way when the call was made does not count, and a day is always allowed.
  expect(expired('2026-12-23T10:00:00-05:00', '2026-12-23T17:00:00-05:00')).toBe(false)
  expect(expired('2026-12-23T10:00:00-05:00', '2026-12-24T16:00:00-05:00')).toBe(true)
  expect(expired('2026-12-23T08:00:00-05:00', '2026-12-23T17:00:00-05:00')).toBe(false)
  // Without the index's sessions, weekdays stand in for them.
  expect(expired(afterEarlyClose, '2026-12-27T12:00:00-05:00', [])).toBe(true)
  expect(expired('2026-12-18T17:00:00-05:00', '2026-12-21T12:00:00-05:00', [])).toBe(false)
  expect(expired(afterEarlyClose, '2027-01-08T12:00:00-05:00', ['2026-12-24'])).toBe(true)
})
