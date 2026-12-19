import { expect, it, vi } from 'vitest'
import { latestReason, decideOrders, processOrders, boardLot, brokerPrice, reservedCash, launchDebate, type OrderFacts } from '../../server/lib/briefs/orders'

const now = new Date('2026-03-09T16:30Z')
const buy = { id: 'c', symbol: 'US.X', action: 'buy' as const, reason: 'growth', confidence: 75 }
const sell = { ...buy, action: 'sell' as const }
const debate = { decisionId: 'decision', rating: 'strong-buy', ownerVerdict: 'add', finishedAt: now }
const facts: OrderFacts = {
  call: buy, locked: false, working: false, pending: false, accId: 'target', trdEnv: 'REAL',
  held: 1050, lot: 100, price: 10, fx: 2, cash: 2750, sellable: 1050, planned: 500, debate,
}

it('uses the newest reason for the same symbol and action, falling back to the recorded call', () => {
  const unrelated = [{ ...sell, reason: 'sell instead' }, { ...buy, symbol: 'US.Y', reason: 'different stock' }]
  expect(latestReason(buy, [unrelated, [{ ...buy, reason: 'corrected' }], [buy]])).toBe('corrected')
  expect(latestReason(buy, [null, unrelated, []])).toBe('growth')
  expect(buy.reason).toBe('growth')
})

it('never sells locked shares or more than the target holds, rounding down to lots', () => {
  const sale = { ...facts, call: sell }
  expect(decideOrders([{ ...sale, locked: true }], now).skipped[0]?.reason).toMatch(/locked/)
  expect(decideOrders([{ ...sale, held: 0 }], now).proposals).toEqual([])
  expect(decideOrders([sale], now).proposals[0]?.input).toMatchObject({ qty: 1000, side: 'SELL', accId: 'target' })
  expect(decideOrders([{ ...sale, call: { ...sell, action: 'trim' } }], now).proposals[0]?.input.qty).toBe(300)
})

it('caps the plan by the broker cash limit in trading currency, sharing it across calls', () => {
  const cash = 2750
  const other = { ...facts, call: { ...buy, id: '2', symbol: 'US.Y', confidence: 60 } }
  const result = decideOrders([other, { ...facts, cash }], now)
  expect(result.proposals).toHaveLength(1)
  expect(result.proposals[0]?.input).toMatchObject({ source: 'brief', decisionId: 'decision', trdEnv: 'REAL', qty: 200, symbol: buy.symbol })
  expect(decideOrders([{ ...facts, planned: 100 }], now).proposals[0]?.input.qty).toBe(100)
})

it.each(['lot', 'price', 'cash', 'fx', 'planned', 'accId'] as const)('skips when %s is missing', key => {
  const result = decideOrders([{ ...facts, [key]: null }], now)
  expect(result.proposals).toEqual([])
  expect(result.skipped[0]?.reason).toBeTruthy()
})

it.each(['hold', 'trim', 'do-not-add'])('blocks the owner verdict %s even on a strong buy', ownerVerdict => {
  expect(decideOrders([{ ...facts, debate: { ...debate, ownerVerdict } }], now).proposals).toEqual([])
})

it('requires a buy rating at most seven days old', () => {
  const at = (age: number) => ({ ...facts, debate: { ...debate, finishedAt: new Date(+now - age) } })
  expect(decideOrders([at(604800000)], now).proposals).toHaveLength(1)
  expect(decideOrders([at(604800001)], now).proposals).toEqual([])
  expect(decideOrders([{ ...facts, debate: { ...debate, rating: 'hold' } }], now).proposals).toEqual([])
})

it('queues nothing without a debate and starts only the strongest unblocked call', async () => {
  const start = vi.fn()
  const queue = vi.fn()
  const missing = { ...facts, debate: null }
  const high = { ...missing, call: { ...buy, action: 'add' as const, id: 'high', symbol: 'US.Y', confidence: 90 } }
  await processOrders([missing, high, { ...facts, pending: true }, { ...facts, working: true }], now, { start, queue })
  expect(start).toHaveBeenCalledOnce()
  expect(start).toHaveBeenCalledWith(high.call)
  expect(queue).not.toHaveBeenCalled()
})

it('does not keep starting debates for the same call after its own run finishes', () => {
  const afterRun = { ...facts, debated: true, debate: { ...debate, rating: 'hold' } }
  expect(decideOrders([afterRun], now).debate).toBeUndefined()
  expect(decideOrders([{ ...afterRun, debate }], now).proposals).toHaveLength(1)
})

it.each(['lot', 'price', 'cash', 'fx', 'planned'] as const)('checks %s before spending the debate', key => {
  const lower = { ...facts, call: { ...buy, symbol: 'US.Y', confidence: 50 }, debate: null }
  expect(decideOrders([{ ...facts, debate: null, [key]: null }, lower], now).debate).toEqual(lower.call)
  expect(decideOrders([{ ...facts, debate: null, cash: 999 }], now).debate).toBeUndefined()
})

it.each(['sell', 'trim'] as const)('caps %s at the sellable quantity before rounding', action => {
  const sale = { ...facts, call: { ...sell, action }, sellable: 215 }
  expect(decideOrders([sale], now).proposals[0]?.input.qty).toBe(200)
  expect(decideOrders([{ ...sale, sellable: 0 }], now).proposals).toEqual([])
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

it('isolates a bad proposal, retaining only temporary failures for retry and still starting the debate', async () => {
  const queue = vi.fn().mockRejectedValueOnce({ statusCode: 422 }).mockRejectedValueOnce({ status: 503 }).mockResolvedValue(undefined)
  const start = vi.fn()
  const calls = ['A', 'B', 'C', 'D', 'E'].map((id, i) => ({
    ...facts, planned: 100, cash: 10000, call: { ...buy, id, symbol: 'US.' + id }, debate: i < 3 ? debate : null,
  }))
  const skipped = await processOrders(calls, now, { queue, start })
  expect(queue).toHaveBeenCalledTimes(3)
  expect(start).toHaveBeenCalledWith(calls[3]?.call)
  expect(skipped.filter(s => !s.retry).map(s => s.call.id)).toEqual(['A'])
})

it('releases only failed starts and always drains an opened stream even if recording fails', async () => {
  const release = vi.fn()
  const drain = vi.fn()
  const start = vi.fn().mockRejectedValueOnce(new Error('start')).mockResolvedValue({ id: 'run' })
  const record = vi.fn().mockRejectedValue(new Error('record'))
  const deps = { start, release, record, drain }
  await expect(launchDebate(deps)).rejects.toThrow('start')
  expect(release).toHaveBeenCalledOnce()
  expect(drain).not.toHaveBeenCalled()
  await expect(launchDebate(deps)).rejects.toThrow('record')
  expect(release).toHaveBeenCalledOnce()
  expect(drain).toHaveBeenCalledWith({ id: 'run' })
})

it.each(['HK.00700', 'SG.D05', 'JP.7203', 'SH.600519', 'SZ.000001'])('requires the broker lot for %s', symbol => {
  expect(boardLot(symbol, 200)).toBe(200)
  expect(boardLot(symbol, null)).toBeNull()
})

it('does not spend a debate on cash already needed by a confirmed proposal', () => {
  const unconfirmed = { ...facts, debate: null, call: { ...buy, symbol: 'US.Y', confidence: 98 } }
  expect(decideOrders([unconfirmed, facts], now).debate).toBeUndefined()
})

it('rejects delayed intraday prints after the close and uses the latest session close', () => {
  const after = new Date('2026-03-09T20:04Z')
  const price = (quoteTime: string) => brokerPrice('US.X', { lastPrice: 12, prevClosePrice: 9, quoteTime }, after)
  expect(price('2026-03-09T19:45Z')).toBeNull()
  expect(price('2026-03-09T20:00Z')).toBe(12)
})
