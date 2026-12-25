import { describe, expect, it } from 'vitest'
import type { FullPortfolio } from '../../server/lib/holdings'
import { buildPlanningSnapshot, buildPlanningSummary, mergePlanningSnapshotHistory, normalizePlanningSettings } from '../../server/lib/planning'

function portfolio(overrides: Partial<FullPortfolio> = {}): FullPortfolio {
  return {
    net_worth_total: 100_000,
    net_worth_currency: 'MYR',
    cash_total: 5_000,
    positions_value: 95_000,
    total_pnl_pct: 12,
    accounts: [],
    positions: [
      {
        symbol: 'NVDA',
        name: 'NVIDIA',
        quantity: 10,
        market_price: 2_500,
        market_value: 25_000,
        investment: 10_000,
        allocation_pct: 25,
        pnl_pct: 150,
        asset_class: 'EQUITY',
        sectors: ['Technology'],
        currency: 'USD',
      },
      {
        symbol: 'VOO',
        name: 'Vanguard S&P 500 ETF',
        quantity: 100,
        market_price: 700,
        market_value: 70_000,
        investment: 65_000,
        allocation_pct: 70,
        pnl_pct: 7.7,
        asset_class: 'EQUITY',
        sectors: ['ETF'],
        currency: 'USD',
      },
    ],
    moomoo_paper: [],
    moomoo_live: [],
    ghostfolio_status: 'ok',
    ...overrides,
  }
}

describe('planning summary', () => {
  it('takes the cash bucket from LIQUIDITY holdings, which already add up to net worth, rather than the smaller cash total', () => {
    const out = buildPlanningSummary(portfolio({
      net_worth_total: 100_000,
      cash_total: 5_000,
      positions_value: 95_000,
      positions: [
        { symbol: 'VOO', name: 'VOO', quantity: 100, market_price: 800, market_value: 80_000, investment: 70_000, allocation_pct: 80, pnl_pct: 7, asset_class: 'EQUITY', sectors: [], currency: 'USD' },
        { symbol: 'MMF', name: 'Money market', quantity: 20_000, market_price: 1, market_value: 20_000, investment: 20_000, allocation_pct: 20, pnl_pct: 0, asset_class: 'LIQUIDITY', sectors: [], currency: 'MYR' },
      ],
    }))
    expect(out.allocation_rows.reduce((sum, row) => sum + row.actual_pct, 0)).toBeCloseTo(100)
    expect(out.allocation_rows.find(r => r.key === 'cash')?.current_value).toBe(20_000)
  })

  it('counts cash once when Ghostfolio lists it as a LIQUIDITY holding as well as in the cash total', () => {
    const out = buildPlanningSummary(portfolio({
      net_worth_total: 100_000,
      cash_total: 25_000,
      positions_value: 75_000,
      positions: [
        { symbol: 'VOO', name: 'VOO', quantity: 100, market_price: 750, market_value: 75_000, investment: 70_000, allocation_pct: 75, pnl_pct: 7, asset_class: 'EQUITY', sectors: [], currency: 'USD' },
        { symbol: 'USD', name: 'USD', quantity: 25_000, market_price: 1, market_value: 25_000, investment: 25_000, allocation_pct: 25, pnl_pct: 0, asset_class: 'LIQUIDITY', sectors: [], currency: 'USD' },
      ],
    }))
    const total = out.allocation_rows.reduce((sum, row) => sum + row.actual_pct, 0)
    expect(total).toBeCloseTo(100)
    expect(out.allocation_rows.find(r => r.key === 'cash')?.current_value).toBe(25_000)
    expect(out.allocation_rows.find(r => r.key === 'other')).toBeUndefined()
    expect(out.concentration.top_position?.symbol).toBe('VOO')
  })

  it('computes allocation drift and rebalance values from the full portfolio', () => {
    const out = buildPlanningSummary(portfolio())

    expect(out.base_currency).toBe('MYR')
    expect(out.net_worth_total).toBe(100_000)
    expect(out.allocation_rows).toContainEqual({
      key: 'cash',
      label: 'Cash',
      target_pct: 10,
      actual_pct: 5,
      current_value: 5_000,
      target_value: 10_000,
      drift_pct: -5,
      action_value: 5_000,
      action: 'buy',
    })
    expect(out.allocation_rows).toContainEqual({
      key: 'equity',
      label: 'Equity',
      target_pct: 85,
      actual_pct: 95,
      current_value: 95_000,
      target_value: 85_000,
      drift_pct: 10,
      action_value: -10_000,
      action: 'sell',
    })
  })

  it('rounds net worth to cents and carries no copy of the settings or of its own rows', () => {
    const out = buildPlanningSummary(portfolio({ net_worth_total: 151581.33838376327 }))
    expect(out.net_worth_total).toBe(151581.34)
    expect(Object.keys(out)).not.toEqual(expect.arrayContaining(['rebalance_actions']))
    expect(out).not.toHaveProperty('assumptions')
    expect(out).not.toHaveProperty('target_model')
  })

  it('has no goal for the monthly contribution, which is an input and not a target to reach', () => {
    for (const monthly_contribution of [0, 4_000]) {
      const out = buildPlanningSummary(portfolio(), { monthly_contribution })
      expect(out.goals.map(g => g.key)).toEqual(['cash_reserve', 'concentration'])
    }
  })

  it('surfaces cash reserve and concentration goals', () => {
    const out = buildPlanningSummary(portfolio())

    expect(out.goals).toContainEqual({
      key: 'cash_reserve',
      label: 'Cash Reserve',
      current_value: 5_000,
      target_value: 10_000,
      progress_pct: 50,
      reached: false,
      note: 'Cash is below the 10% reserve target.',
    })
    expect(out.concentration.top_position).toMatchObject({
      symbol: 'VOO',
      allocation_pct: 70,
    })
    expect(out.concentration.positions_over_10_pct).toBe(2)
    expect(out.concentration.positions_over_20_pct).toBe(2)
  })

  it('adds a 0% row for a held bucket the target model does not mention', () => {
    // 5k cash + 65k equity + 30k crypto against the default cash/equity/bond
    // model. Without the crypto row, equity read 65% vs 85% target ("buy
    // 20k") on a fully invested portfolio and the rows summed to 70%.
    const out = buildPlanningSummary(portfolio({
      positions: [
        {
          symbol: 'NVDA', name: 'NVIDIA', quantity: 10, market_price: 6_500, market_value: 65_000,
          investment: 50_000, allocation_pct: 65, pnl_pct: 30, asset_class: 'EQUITY', sectors: [], currency: 'USD',
        },
        {
          symbol: 'BTC-USD', name: 'Bitcoin', quantity: 1, market_price: 30_000, market_value: 30_000,
          investment: 20_000, allocation_pct: 30, pnl_pct: 50, asset_class: 'CRYPTOCURRENCY', sectors: [], currency: 'USD',
        },
      ],
    }))
    const crypto = out.allocation_rows.find(row => row.key === 'crypto')
    expect(crypto).toMatchObject({ label: 'Crypto', target_pct: 0, actual_pct: 30, current_value: 30_000, action: 'sell' })
    expect(out.allocation_rows.reduce((sum, row) => sum + row.actual_pct, 0)).toBe(100)
    // A submitted crypto target survives normalisation instead of being dropped.
    const kept = buildPlanningSummary(portfolio(), {
      target_model: [
        { key: 'cash', label: 'Cash', target_pct: 10 },
        { key: 'equity', label: 'Equity', target_pct: 60 },
        { key: 'bond', label: 'Bonds', target_pct: 5 },
        { key: 'crypto', label: 'Crypto', target_pct: 25 },
      ],
      monthly_expenses: 0,
      emergency_fund_months: 6,
      monthly_contribution: 0,
    })
    expect(kept.allocation_rows.map(r => [r.key, r.target_pct])).toEqual([
      ['cash', 10], ['equity', 60], ['bond', 5], ['crypto', 25],
    ])
  })

  it('uses custom target allocations when settings are provided', () => {
    const out = buildPlanningSummary(portfolio(), {
      target_model: [
        { key: 'cash', label: 'Cash', target_pct: 20 },
        { key: 'equity', label: 'Equity', target_pct: 70 },
        { key: 'bond', label: 'Bonds', target_pct: 10 },
      ],
      monthly_expenses: 0,
      emergency_fund_months: 6,
      monthly_contribution: 0,
    })

    expect(out.allocation_rows.find(row => row.key === 'cash')).toMatchObject({
      target_pct: 20,
      target_value: 20_000,
      drift_pct: -15,
      action_value: 15_000,
    })
    expect(out.allocation_rows.find(row => row.key === 'equity')).toMatchObject({
      target_pct: 70,
      target_value: 70_000,
      drift_pct: 25,
      action_value: -25_000,
    })
  })

  it('uses emergency fund assumptions for cash reserve goal', () => {
    const out = buildPlanningSummary(portfolio(), {
      target_model: [
        { key: 'cash', label: 'Cash', target_pct: 10 },
        { key: 'equity', label: 'Equity', target_pct: 85 },
        { key: 'bond', label: 'Bonds', target_pct: 5 },
      ],
      monthly_expenses: 6_000,
      emergency_fund_months: 6,
      monthly_contribution: 4_000,
    })

    expect(out.goals.find(goal => goal.key === 'cash_reserve')).toMatchObject({
      target_value: 36_000,
      progress_pct: 13.89,
      reached: false,
      note: 'Cash is below the 6-month reserve target.',
    })
  })

  it('normalizes incomplete settings without losing valid custom values', () => {
    const out = normalizePlanningSettings({
      target_model: [
        { key: 'cash', label: 'Cash Buffer', target_pct: 15 },
        { key: 'equity', label: 'Growth', target_pct: 80 },
      ],
      monthly_expenses: -10,
      emergency_fund_months: 18,
      monthly_contribution: 2500,
      liabilities: [
        { id: 'mortgage', name: 'Mortgage', balance: 250000.123, interest_rate_pct: 4.219, minimum_payment: 1800.123 },
        { id: '', name: '', balance: -1, interest_rate_pct: -2, minimum_payment: -3 },
      ],
      cashflow_items: [
        { id: 'salary', name: 'Salary', kind: 'income', amount: 12000.129 },
        { id: 'bad', name: 'Bad', kind: 'unknown', amount: 99 },
        { id: '', name: '', kind: 'expense', amount: -1 },
      ],
    })

    expect(out.target_model.map(t => [t.key, t.label, t.target_pct])).toEqual([
      ['cash', 'Cash Buffer', 15],
      ['equity', 'Growth', 80],
      ['bond', 'Bonds', 5],
    ])
    expect(out.monthly_expenses).toBe(0)
    expect(out.emergency_fund_months).toBe(18)
    expect(out.monthly_contribution).toBe(2500)
    expect(out.liabilities).toEqual([
      {
        id: 'mortgage',
        name: 'Mortgage',
        balance: 250000.12,
        interest_rate_pct: 4.22,
        minimum_payment: 1800.12,
      },
    ])
    expect(out.cashflow_items).toEqual([
      {
        id: 'salary',
        name: 'Salary',
        kind: 'income',
        amount: 12000.13,
      },
    ])
  })

  it('preserves an explicitly zeroed target bucket without inflating the total', () => {
    // Repro of the /portfolio save-wedge bug: the UI submits all three
    // buckets with one set to 0 and the rest balanced to 100. normalize must
    // not silently re-inflate the zeroed bucket to its default %, otherwise
    // the returned model no longer sums to 100, targetTotalOk turns false,
    // and the save button locks out.
    const out = normalizePlanningSettings({
      target_model: [
        { key: 'cash', label: 'Cash', target_pct: 10 },
        { key: 'equity', label: 'Equity', target_pct: 90 },
        { key: 'bond', label: 'Bonds', target_pct: 0 },
      ],
      monthly_expenses: 0,
      emergency_fund_months: 6,
      monthly_contribution: 0,
    })

    expect(out.target_model.reduce((sum, t) => sum + t.target_pct, 0)).toBe(100)
    // Idempotent: re-normalizing the saved model keeps the 100 total, so the
    // page can round-trip settings without wedging the save button.
    const again = normalizePlanningSettings(out)
    expect(again.target_model.reduce((sum, t) => sum + t.target_pct, 0)).toBe(100)
  })

  it('subtracts liabilities from net worth and summarizes monthly cashflow', () => {
    const out = buildPlanningSummary(portfolio(), {
      target_model: [
        { key: 'cash', label: 'Cash', target_pct: 10 },
        { key: 'equity', label: 'Equity', target_pct: 85 },
        { key: 'bond', label: 'Bonds', target_pct: 5 },
      ],
      monthly_expenses: 6_000,
      emergency_fund_months: 6,
      monthly_contribution: 4_000,
      liabilities: [
        { id: 'mortgage', name: 'Mortgage', balance: 250_000, interest_rate_pct: 4.2, minimum_payment: 1800 },
        { id: 'card', name: 'Credit Card', balance: 5_000, interest_rate_pct: 18, minimum_payment: 300 },
      ],
      cashflow_items: [
        { id: 'salary', name: 'Salary', kind: 'income', amount: 12_000 },
        { id: 'rent', name: 'Rent', kind: 'expense', amount: 3_000 },
        { id: 'dca', name: 'DCA', kind: 'saving', amount: 4_000 },
      ],
    })

    expect(out.net_worth_adjusted).toBe(-155_000)
    expect(out.liabilities).toMatchObject({
      total_balance: 255_000,
      monthly_minimum_payment: 2_100,
      weighted_interest_rate_pct: 4.47,
    })
    expect(out.liabilities.rows.map(row => row.id)).toEqual(['card', 'mortgage'])
    expect(out.cashflow).toEqual({
      monthly_income: 12_000,
      monthly_expenses: 3_000,
      monthly_savings: 4_000,
      monthly_surplus: 5_000,
      savings_rate_pct: 33.33,
    })
    expect(out.goals.find(goal => goal.key === 'debt_load')).toMatchObject({
      current_value: 255_000,
      target_value: 0,
      progress_pct: 0,
      reached: false,
    })
  })

  it('uses one monthly expense figure for the cashflow and the emergency fund', () => {
    const rent = { id: 'rent', name: 'Rent', kind: 'expense', amount: 3_000 }
    const salary = { id: 'salary', name: 'Salary', kind: 'income', amount: 9_000 }
    const read = (monthly_expenses: number, cashflow_items: unknown[]) => {
      const out = buildPlanningSummary(portfolio(), {
        target_model: [{ key: 'cash', label: 'Cash', target_pct: 0 }, { key: 'equity', label: 'Equity', target_pct: 100 }],
        monthly_expenses, emergency_fund_months: 6, cashflow_items,
      })
      return [out.cashflow.monthly_expenses, out.goals.find(g => g.key === 'cash_reserve')!.target_value]
    }
    expect(read(0, [rent])).toEqual([3_000, 18_000])
    expect(read(5_000, [rent])).toEqual([3_000, 18_000])
    // Listing only income says nothing about expenses, so the single figure stands.
    expect(read(5_000, [salary])).toEqual([5_000, 30_000])
    expect(read(0, [salary])).toEqual([0, 0])
  })

  it('keeps the monthly contribution as savings until a saving is listed', () => {
    const savings = (cashflow_items: unknown[]) =>
      buildPlanningSummary(portfolio(), { monthly_contribution: 1_500, cashflow_items }).cashflow.monthly_savings
    expect(savings([{ id: 's', name: 'Salary', kind: 'income', amount: 9_000 }])).toBe(1_500)
    expect(savings([{ id: 'd', name: 'DCA', kind: 'saving', amount: 2_000 }])).toBe(2_000)
  })

  it('builds a compact net-worth snapshot for history capture', () => {
    const summary = buildPlanningSummary(portfolio(), {
      liabilities: [
        { id: 'card', name: 'Credit Card', balance: 5_000, interest_rate_pct: 18, minimum_payment: 300 },
      ],
      cashflow_items: [
        { id: 'salary', name: 'Salary', kind: 'income', amount: 12_000 },
        { id: 'dca', name: 'DCA', kind: 'saving', amount: 4_000 },
      ],
    })

    expect(buildPlanningSnapshot(summary, new Date('2026-05-16T09:30:00.000Z'))).toEqual({
      captured_at: '2026-05-16T09:30:00.000Z',
      date: '2026-05-16',
      base_currency: 'MYR',
      net_worth_total: 100_000,
      net_worth_adjusted: 95_000,
      liabilities_total: 5_000,
      cash_total: 5_000,
      positions_value: 95_000,
      monthly_surplus: 8_000,
      savings_rate_pct: 33.33,
    })
  })

  it('keeps one snapshot per day and caps history length', () => {
    const existing = Array.from({ length: 3 }, (_, index) => ({
      captured_at: `2026-05-${String(index + 10).padStart(2, '0')}T00:00:00.000Z`,
      date: `2026-05-${String(index + 10).padStart(2, '0')}`,
      base_currency: 'MYR',
      net_worth_total: 100_000 + index,
      net_worth_adjusted: 99_000 + index,
      liabilities_total: 1_000,
      cash_total: 5_000,
      positions_value: 95_000,
      monthly_surplus: 1_000,
      savings_rate_pct: null,
    }))
    const replacement = {
      ...existing[1],
      captured_at: '2026-05-11T12:00:00.000Z',
      net_worth_total: 123_456,
      net_worth_adjusted: 122_456,
    }

    expect(mergePlanningSnapshotHistory(existing, replacement, 2)).toEqual([
      replacement,
      existing[2],
    ])
  })

  describe('locked holdings', () => {
    // 150k net worth: 15k cash, 75k equity, 20k bonds and a 40k pension the
    // owner cannot sell. Investable is 110k.
    const withPension = () => portfolio({
      net_worth_total: 150_000,
      cash_total: 15_000,
      positions_value: 135_000,
      positions: [
        { symbol: 'VOO', name: 'VOO', quantity: 100, market_price: 750, market_value: 75_000, investment: 70_000, allocation_pct: 50, pnl_pct: 7, asset_class: 'EQUITY', data_source: 'YAHOO', sectors: [], currency: 'USD' },
        { symbol: 'AGG', name: 'AGG', quantity: 200, market_price: 100, market_value: 20_000, investment: 20_000, allocation_pct: 13.33, pnl_pct: 0, asset_class: 'FIXED_INCOME', data_source: 'YAHOO', sectors: [], currency: 'USD' },
        { symbol: 'GF_KWSP', name: 'KWSP', quantity: 1, market_price: 40_000, market_value: 40_000, investment: 30_000, allocation_pct: 26.67, pnl_pct: 33, asset_class: 'FIXED_INCOME', data_source: 'MANUAL', sectors: [], currency: 'MYR' },
      ],
    })

    it('locks the pension by default and reports it once, outside the allocation', () => {
      const out = buildPlanningSummary(withPension())
      expect(out.net_worth_total).toBe(150_000)
      expect(out.investable_total).toBe(110_000)
      expect(out.locked).toEqual({ total: 40_000, holdings: [{ symbol: 'GF_KWSP', name: 'KWSP', value: 40_000 }] })
    })

    it('computes allocation rows over the investable subtotal', () => {
      const out = buildPlanningSummary(withPension())
      expect(out.allocation_rows.find(r => r.key === 'bond')).toMatchObject({
        current_value: 20_000, actual_pct: 18.18, target_value: 5_500, action: 'sell', action_value: -14_500,
      })
      expect(out.allocation_rows.find(r => r.key === 'equity')).toMatchObject({
        current_value: 75_000, actual_pct: 68.18, target_value: 93_500, action: 'buy', action_value: 18_500,
      })
      expect(out.allocation_rows.reduce((sum, r) => sum + r.current_value, 0)).toBe(110_000)
      expect(out.allocation_rows.reduce((sum, r) => sum + r.actual_pct, 0)).toBeCloseTo(100, 1)
    })

    it('leaves a locked holding out of concentration and weighs the rest against investable assets', () => {
      const out = buildPlanningSummary(withPension())
      expect(out.concentration.top_position).toEqual({ symbol: 'VOO', allocation_pct: 68.18 })
      expect(out.concentration.positions_over_20_pct).toBe(1)
    })

    it('counts everything when the owner unlocks the pension', () => {
      const out = buildPlanningSummary(withPension(), { locked_symbols: [] })
      expect(out.investable_total).toBe(150_000)
      expect(out.locked).toEqual({ total: 0, holdings: [] })
      expect(out.allocation_rows.find(r => r.key === 'bond')?.current_value).toBe(60_000)
      expect(out.concentration.top_position?.symbol).toBe('VOO')
    })

    it('keeps the owner\'s own list of locked holdings, without duplicates or blanks', () => {
      expect(normalizePlanningSettings({}).locked_symbols).toEqual(['GF_KWSP'])
      expect(normalizePlanningSettings({ locked_symbols: [] }).locked_symbols).toEqual([])
      expect(normalizePlanningSettings({ locked_symbols: ['AGG', ' AGG ', '', 7, 'GF_KWSP'] }).locked_symbols).toEqual(['AGG', 'GF_KWSP'])
    })

    it('states drift and concentration as numbers, with no severity words', () => {
      const text = JSON.stringify(buildPlanningSummary(withPension()))
      expect(text).not.toMatch(/critical|alert|behind|severity|watch/i)
    })
  })
})
