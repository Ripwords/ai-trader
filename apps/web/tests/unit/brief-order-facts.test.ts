import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { expect, it, vi } from 'vitest'
import { decideOrders, loadOrderFacts, processOrders } from '../../server/lib/briefs/orders'
import { normalizePlanningSettings } from '../../server/lib/planning'
import { getPlanningSettings } from '../../server/lib/planning-settings'

const api = vi.hoisted(() => ({ getSnapshot: vi.fn(), get: vi.fn(), getPortfolio: vi.fn() }))
const portfolioStatus = { ghostfolio_status: 'ok', positions_unavailable: false }
const committed: { createdAt: string, symbol: string, price: string, qty: number }[] = []
const pending = { symbol: 'US.P', side: 'SELL', accId: '42', trdEnv: 'REAL', qty: 1, price: '10' }
const working = { code: 'US.W', side: 'SELL', acc_id: '42', trd_env: 'REAL', qty: 6, dealt_qty: 2, price: 5 }
vi.mock('../../db/client', () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: (where: SQL) => {
          const { params } = new PgDialect().sqlToQuery(where)
          if (!params.includes('brief')) return [pending, { ...pending, symbol: 'US.A', side: 'BUY' }]
          const since = params.find(p => typeof p === 'string' && /^\d{4}-/.test(p))
          return committed.filter(row => row.createdAt >= String(since))
        },
      }),
    }),
  }),
}))
vi.mock('../../server/llm/http', () => ({ getApiClient: () => api }))
vi.mock('../../server/db/repo', () => ({ getOwnerId: async () => 'owner' }))
vi.mock('../../server/lib/trading-settings', () => ({ getTradingSettings: async () => ({ accId: '42', trdEnv: 'REAL' }) }))
vi.mock('../../server/lib/open-orders', () => ({
  loadOpenOrders: async () => ({
    accounts: [{ acc_id: '42', trd_env: 'REAL' }], failures: [],
    orders: [working, { ...working, code: 'US.B', side: 'BUY' }],
  }),
}))
vi.mock('../../server/lib/notification-settings', () => ({ getNotificationSettings: async () => ({ timezone: 'Asia/Kuala_Lumpur' }) }))
vi.mock('../../server/lib/planning-settings', () => ({
  getPlanningSettings: vi.fn(async () => ({
    monthly_contribution: 500, locked_symbols: [], target_model: [{ key: 'bond', target_pct: 0 }],
  })),
}))
vi.mock('../../server/lib/portfolio-cache', () => ({
  getFullPortfolioCached: async () => ({
    ...portfolioStatus, positions: [{ symbol: 'X', market_price: 9999, asset_class: 'EQUITY', market_value: 100 }],
    moomoo_live_cash: { MYR: 20000 }, net_worth_total: 20000, net_worth_currency: 'USD',
  }),
}))
vi.mock('../../server/lib/yahoo', () => ({
  toYahooSymbol: (symbol: string) => symbol.slice(3), getFxRate: async (from: string) => from === 'MYR' ? 0.25 : 1,
  getYahooQuote: async () => ({ lastPrice: 10.01, currency: 'USD', updateTime: '2026-12-24T18:00:00.000Z' }),
}))

it('checks both sides, prices the plan from the broker and subtracts pending and unfilled buys', async () => {
  const now = new Date('2026-03-09T16:30Z')
  api.getSnapshot.mockImplementation(async ({ code }: { code: string }) => {
    if (code === 'US.BAD') throw { status: 503 }
    return { code, lastPrice: 10, quoteTime: now.toISOString(), lotSize: 1 }
  })
  api.get.mockResolvedValue({ max_cash_buy: 10, max_position_sell: 3 })
  api.getPortfolio.mockResolvedValue({ positions: [{ code: 'US.S', qty: 9 }] })
  const calls = ['P', 'W', 'BAD', 'X', 'S'].map(id => ({
    id, briefId: 'brief', decisionId: id, symbol: 'US.' + id, action: id === 'S' ? 'sell' as const : 'buy' as const, reason: 'change', confidence: 80,
  }))
  const facts = await loadOrderFacts(calls, now)
  expect(api.getSnapshot).toHaveBeenCalledTimes(3)
  expect(api.get).toHaveBeenCalledWith('/quote/order-limits', { code: 'US.X', price: 10, acc_id: '42', trd_env: 'REAL' })
  expect(facts).toMatchObject([
    { pending: true }, { working: true }, { retry: true },
    { price: 10, planned: 50, cash: 100, reserved: 30 }, { held: 9, sellable: 3 },
  ])
  expect(decideOrders(facts)).toMatchObject({
    proposals: [{ input: { symbol: 'US.X', decisionId: 'X', qty: 7 } }, { input: { symbol: 'US.S', decisionId: 'S', qty: 3 } }],
  })
})

it('uses only native cash for missing broker limits and respects an explicit zero', async () => {
  const now = new Date('2026-03-09T16:30Z')
  api.getSnapshot.mockImplementation(async ({ code }: { code: string }) => ({ code, lastPrice: 10, quoteTime: now.toISOString() }))
  api.get.mockResolvedValueOnce({ max_cash_buy: null }).mockResolvedValueOnce({ max_cash_buy: 0 })
  api.getPortfolio.mockResolvedValue({ positions: [], cash_by_currency: { MYR: 20000, USD: 55 } })
  const facts = await loadOrderFacts(['X', 'Y'].map(id => ({
    id, briefId: 'brief', decisionId: id, symbol: 'US.' + id, action: 'buy' as const, reason: 'change', confidence: 80,
  })), now)
  expect(facts).toMatchObject([{ cash: 55 }, { cash: 0 }])
})

it.each([
  { contribution: 500, bankSavings: 0, planned: 50 },
  { contribution: 500, bankSavings: 200, planned: 50 },
  { contribution: 0, bankSavings: 200, planned: null },
])('sizes buys from $contribution to invest with $bankSavings in bank savings', async ({ contribution, bankSavings, planned }) => {
  const now = new Date('2026-03-09T16:30Z')
  vi.mocked(getPlanningSettings).mockResolvedValueOnce(normalizePlanningSettings({
    monthly_contribution: contribution,
    target_model: [{ key: 'bond', target_pct: 0 }],
    cashflow_items: [
      { id: 'salary', name: 'Salary', kind: 'income', amount: 3000 },
      { id: 'rent', name: 'Rent', kind: 'expense', amount: 1000 },
      ...(bankSavings ? [{ id: 'bank', name: 'Bank savings', kind: 'saving', amount: bankSavings }] : []),
    ],
  }))
  api.getSnapshot.mockResolvedValueOnce({ code: 'US.X', lastPrice: 10, quoteTime: now.toISOString() })
  api.get.mockResolvedValueOnce({ max_cash_buy: 100 })
  const facts = await loadOrderFacts([{ id: 'X', briefId: 'brief', decisionId: 'x', symbol: 'US.X', action: 'buy', reason: 'change', confidence: 80 }], now)
  expect(facts).toMatchObject([{ planned }])
})

it('spends the bond share of the contribution on a Treasury fund not held yet, not the share meant for stocks', async () => {
  const now = new Date('2026-03-09T16:30Z')
  const planned = async (bucket: 'bond' | 'equity') => {
    vi.mocked(getPlanningSettings).mockResolvedValueOnce(normalizePlanningSettings({
      monthly_contribution: 500, target_model: (['cash', 'equity', 'bond', 'commodity', 'crypto', 'real_estate', 'other'] as const).map(key => ({ key, target_pct: key === bucket ? 100 : 0 })),
    }))
    api.getSnapshot.mockResolvedValueOnce({ code: 'US.SGOV', lastPrice: 10, quoteTime: now.toISOString() })
    api.get.mockResolvedValueOnce({ max_cash_buy: 100 })
    const [fact] = await loadOrderFacts([{ id: 'S', briefId: 'brief', decisionId: 's', symbol: 'US.SGOV', action: 'buy', reason: 'park cash', confidence: 80 }], now)
    return fact?.planned
  }
  expect(await planned('bond')).toBe(50)
  expect(await planned('equity')).toBeNull()
})

it.each(['2026-12-19', '2026-12-20'])('queues backed US and Malaysian calls on %s at Friday’s closes', async date => {
  const now = new Date(date + 'T07:30:00+08:00')
  const calls = ['US.X', 'MY.1155'].map(symbol => ({
    id: symbol, briefId: 'brief', decisionId: 'debate-' + symbol, symbol, action: 'trim' as const, reason: 'valuation', confidence: 70,
  }))
  api.getSnapshot.mockImplementation(async ({ code }: { code: string }) => ({
    code, lastPrice: 10, lotSize: code === 'US.X' ? 1 : 100,
    quoteTime: code === 'US.X' ? '2026-12-18T16:00:00-05:00' : '2026-12-18T17:00:00+08:00',
  }))
  api.get.mockResolvedValue({ max_position_sell: 300 })
  api.getPortfolio.mockResolvedValue({ positions: calls.map(c => ({ code: c.symbol, qty: 300 })) })
  const queue = vi.fn(async () => {})
  expect(await processOrders(await loadOrderFacts(calls, now), { queue })).toEqual([])
  for (const call of calls) expect(queue).toHaveBeenCalledWith(call, expect.objectContaining({
    source: 'brief', decisionId: call.decisionId, symbol: call.symbol, qty: 100, price: 10, side: 'SELL',
  }), expect.objectContaining({ price: 10 }))
})

it.each([['ok', true], ['error', false]] as const)('retries only purchases with tracker %s and unavailable positions %s', async (status, unavailable) => {
  const now = new Date('2026-03-09T16:30Z')
  api.getSnapshot.mockImplementation(async ({ code }: { code: string }) => ({ code, lastPrice: 10, quoteTime: now.toISOString() }))
  api.get.mockResolvedValue({ max_cash_buy: 100, max_position_sell: 10 })
  api.getPortfolio.mockResolvedValue({ positions: [{ code: 'US.S', qty: 10 }] })
  const common = { id: 'x', briefId: 'brief', decisionId: 'x', reason: 'growth', confidence: 70 }
  portfolioStatus.ghostfolio_status = status
  portfolioStatus.positions_unavailable = unavailable
  try {
    const result = decideOrders(await loadOrderFacts([
      { ...common, symbol: 'US.X', action: 'add' }, { ...common, symbol: 'US.S', action: 'sell' },
    ], now))
    expect(result.skipped).toMatchObject([{ call: { symbol: 'US.X' }, retry: true }])
    expect(result.proposals).toMatchObject([{ input: { symbol: 'US.S', qty: 10 } }])
  } finally {
    portfolioStatus.ghostfolio_status = 'ok'
    portfolioStatus.positions_unavailable = false
  }
})

it('shares one budget per calendar month in the owner’s zone across briefs, in base currency', async () => {
  // 01:00 on 1 April in Kuala Lumpur, still 31 March in New York and UTC.
  const now = new Date('2026-03-31T17:00Z')
  api.getSnapshot.mockImplementation(async ({ code }: { code: string }) => ({ code, lastPrice: 10, quoteTime: now.toISOString() }))
  api.get.mockResolvedValue({ max_cash_buy: 200 })
  committed.push(
    { createdAt: '2026-03-31T15:59:00.000Z', symbol: 'US.Z', price: '10.000000', qty: 40 },
    { createdAt: '2026-03-31T16:00:00.000Z', symbol: 'MY.1066', price: '4.000000', qty: 300 },
  )
  try {
    const calls = ['first', 'second'].map((briefId, i) => ({
      briefId, id: briefId, symbol: i ? 'US.Y' : 'US.X', decisionId: briefId, action: 'add' as const, reason: 'growth', confidence: 70,
    }))
    const facts = await loadOrderFacts(calls, now)
    expect(facts.reduce((sum, f) => sum + (f.planned ?? 0), 0)).toBe(20)
    expect(facts[0]?.budget).toEqual({ limit: 500, currency: 'USD', since: new Date('2026-03-31T16:00Z') })
  } finally {
    committed.length = 0
  }
})

it('prices a call from the Christmas Eve early close on the holiday after it', async () => {
  api.getSnapshot.mockImplementation(async ({ code }: { code: string }) => ({ code, lastPrice: 10, quoteTime: '2026-12-24T13:00:00-05:00', lotSize: 1 }))
  api.get.mockResolvedValue({ max_position_sell: 9 })
  api.getPortfolio.mockResolvedValue({ positions: [{ code: 'US.S', qty: 9 }] })
  const call = { id: 's', briefId: 'brief', decisionId: 's', symbol: 'US.S', action: 'sell' as const, reason: 'change', confidence: 80 }
  expect(await loadOrderFacts([call], new Date('2026-12-25T22:15Z'))).toMatchObject([{ price: 10, held: 9 }])
})
