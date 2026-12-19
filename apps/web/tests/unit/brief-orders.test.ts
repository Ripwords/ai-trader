import { expect, it, vi } from 'vitest'
import { decideOrders, processOrders, cashInBase, type OrderFacts } from '../../server/lib/briefs/orders'

const now = new Date('2026-03-09T16:30Z')
const buy = { id: 'c', symbol: 'US.X', action: 'buy' as const, reason: 'growth', confidence: 75 }
const sell = { ...buy, action: 'sell' as const }
const debate = { decisionId: 'decision', rating: 'strong-buy', ownerVerdict: 'add', finishedAt: now }
const facts: OrderFacts = {
  call: buy, locked: false, working: false, pending: false, accId: 'target', trdEnv: 'REAL',
  held: 1050, lot: 100, price: 10, fx: 2, cash: 5500, planned: 500, debate,
}

it('never sells locked shares or more than the target holds, rounding down to lots', () => {
  const sale = { ...facts, call: sell }
  expect(decideOrders([{ ...sale, locked: true }], now).skipped[0]?.reason).toMatch(/locked/)
  expect(decideOrders([{ ...sale, held: 0 }], now).proposals).toEqual([])
  expect(decideOrders([sale], now).proposals[0]?.input).toMatchObject({ qty: 1000, side: 'SELL', accId: 'target' })
  expect(decideOrders([{ ...sale, call: { ...sell, action: 'trim' } }], now).proposals[0]?.input.qty).toBe(300)
})

it('caps the plan by converted cash, sharing the balance across calls', async () => {
  const cash = await cashInBase({ USD: 1500, MYR: -500 }, 'MYR', async c => c === 'USD' ? 4 : 1)
  expect(cash).toBe(5500)
  expect(await cashInBase({ USD: 1 }, 'MYR', async () => null)).toBeNull()
  expect(await cashInBase({}, 'MYR', async () => 1)).toBeNull()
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
