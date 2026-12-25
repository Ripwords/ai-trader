import { beforeEach, describe, expect, it, vi } from 'vitest'

describe('holdings summary', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('says moomoo is offline instead of showing an empty broker list', async () => {
    vi.doMock('../../server/llm/mcp', () => ({
      getGhostfolioStatus: vi.fn(async () => 'not_configured'),
      callGhostfolioTool: vi.fn(async () => null),
    }))
    vi.doMock('../../server/llm/http', () => ({
      getApiClient: () => ({ listAccounts: vi.fn(async () => { throw new Error('OpenD down') }) }),
    }))
    const { getFullPortfolio } = await import('../../server/lib/holdings')
    const full = await getFullPortfolio()
    expect(full.moomoo_live).toEqual([])
    expect(full.moomoo_status).toBe('failing')
  })

  it('says when one moomoo account could not be read', async () => {
    vi.doMock('../../server/llm/mcp', () => ({
      getGhostfolioStatus: vi.fn(async () => 'not_configured'),
      callGhostfolioTool: vi.fn(async () => null),
    }))
    vi.doMock('../../server/llm/http', () => ({
      getApiClient: () => ({
        listAccounts: vi.fn(async () => [
          { acc_id: 'live', trd_env: 'REAL', acc_role: 'OWNER' },
          { acc_id: 'paper', trd_env: 'SIMULATE', acc_role: 'OWNER' },
        ]),
        getPortfolio: vi.fn(async ({ trd_env }: { trd_env: string }) => {
          if (trd_env === 'REAL') throw new Error('timeout')
          return { cash: 0, market_val: 0, total_assets: 0, positions: [] }
        }),
      }),
    }))
    const { getFullPortfolio } = await import('../../server/lib/holdings')
    expect((await getFullPortfolio()).moomoo_status).toBe('partial')
    const { getHoldingForSymbol } = await import('../../server/lib/holdings')
    expect((await getHoldingForSymbol('US.NVDA')).moomoo_status).toBe('partial')
  })

  it('tells a tracker whose holdings failed from one with none', async () => {
    const answer = (holdings: unknown) => {
      vi.resetModules()
      vi.doMock('../../server/llm/mcp', () => ({
        getGhostfolioStatus: async () => 'ok',
        callGhostfolioTool: async (name: string) => name === 'get_portfolio_details' ? { summary: { totalValueInBaseCurrency: 900 } } : name === 'get_portfolio_holdings' ? holdings : null,
      }))
      vi.doMock('../../server/llm/http', () => ({ getApiClient: () => ({ listAccounts: async () => [] }) }))
      return import('../../server/lib/holdings').then(m => m.getFullPortfolio())
    }
    expect(await answer(null)).toMatchObject({ ghostfolio_status: 'ok', net_worth_total: 900, positions: [], positions_unavailable: true })
    const { getHoldingForSymbol } = await import('../../server/lib/holdings')
    expect(await getHoldingForSymbol('US.NVDA')).toMatchObject({ moomoo_status: 'ok', positions_unavailable: true })
    expect((await answer({ holdings: [] })).positions_unavailable).toBeUndefined()
  })

  it('finds a broker-only holding by the resolved listing without combining markets', async () => {
    vi.doMock('../../server/llm/mcp', () => ({
      getGhostfolioStatus: async () => 'ok', callGhostfolioTool: async () => ({ holdings: [] }),
    }))
    vi.doMock('../../server/llm/http', () => ({
      getApiClient: () => ({
        listAccounts: async () => [{ acc_id: 'live', trd_env: 'REAL' }],
        getPortfolio: async () => ({
          positions: [{ code: 'MY.1066', qty: 100 }, { code: 'CA.SHOP', qty: 8 }, { code: 'US.SHOP', qty: 12 }],
        }),
      }),
    }))
    const { getHoldingForSymbol } = await import('../../server/lib/holdings')
    expect((await getHoldingForSymbol('1066.KL')).owned_quantity).toBe(100)
    expect((await getHoldingForSymbol('SHOP.TO')).owned_quantity).toBe(8)
    expect((await getHoldingForSymbol('US.SHOP')).owned_quantity).toBe(12)
  })

  it('identifies tracker-only quantities when the broker has no position', async () => {
    vi.doMock('../../server/llm/mcp', () => ({
      getGhostfolioStatus: async () => 'ok',
      callGhostfolioTool: async (name: string) => name === 'get_portfolio_holdings'
        ? { holdings: [{ symbol: 'NVDA', quantity: 10, valueInBaseCurrency: 500 }] }
        : null,
    }))
    vi.doMock('../../server/llm/http', () => ({
      getApiClient: () => ({ listAccounts: async () => [] }),
    }))
    vi.doMock('../../server/lib/yahoo', () => ({
      toYahooSymbol: () => 'NVDA',
    }))
    const { getHoldingForSymbol } = await import('../../server/lib/holdings')
    expect(await getHoldingForSymbol('US.NVDA')).toMatchObject({
      answer_source: 'ghostfolio_tracker', broker_quantity: 0, tracker_quantity: 10, owned_quantity: 10,
    })
  })

  it('does not add Ghostfolio tracker quantity to moomoo broker quantity', async () => {
    vi.doMock('../../server/llm/mcp', () => ({
      getGhostfolioStatus: vi.fn(async () => 'ok'),
      callGhostfolioTool: vi.fn(async (name: string) => {
        if (name === 'get_portfolio_holdings') {
          return {
            holdings: [{
              symbol: 'NVDA',
              quantity: 10,
              valueInBaseCurrency: 50_000,
              investment: 40_000,
              marketPrice: 5_000,
              netPerformancePercent: 0.25,
            }],
          }
        }
        if (name === 'get_portfolio_details') {
          return { summary: { totalValueInBaseCurrency: 100_000 } }
        }
        if (name === 'get_accounts') {
          return { accounts: [{ name: 'Moomoo tracker' }] }
        }
        return null
      }),
    }))

    vi.doMock('../../server/llm/http', () => ({
      getApiClient: () => ({
        listAccounts: vi.fn(async () => [
          { acc_id: 'live', trd_env: 'REAL', acc_role: 'OWNER' },
          { acc_id: 'paper', trd_env: 'SIMULATE', acc_role: 'OWNER' },
        ]),
        getPortfolio: vi.fn(async ({ trd_env }: { trd_env: 'REAL' | 'SIMULATE' }) => ({
          cash: trd_env === 'REAL' ? 1_000 : 2_000,
          market_val: trd_env === 'REAL' ? 4_500 : 900,
          total_assets: trd_env === 'REAL' ? 5_500 : 2_900,
          positions: trd_env === 'REAL'
            ? [{
                code: 'US.NVDA',
                qty: 10,
                cost_price: 400,
                current_price: 450,
                market_val: 4_500,
                pl_val: 500,
                pl_ratio: 0.125,
              }]
            : [{
                code: 'US.NVDA',
                qty: 2,
                cost_price: 400,
                current_price: 450,
                market_val: 900,
                pl_val: 100,
                pl_ratio: 0.125,
              }],
        })),
      }),
    }))

    vi.doMock('../../server/lib/yahoo', () => ({
      toYahooSymbol: (symbol: string) => symbol.replace(/^US\./, ''),
    }))

    const { getHoldingForSymbol } = await import('../../server/lib/holdings')
    const out = await getHoldingForSymbol('US.NVDA')

    expect(out.broker_quantity).toBe(10)
    expect(out.tracker_quantity).toBe(10)
    expect(out.paper_quantity).toBe(2)
    expect(out.owned_quantity).toBe(10)
    expect(out.total_quantity).toBe(10)
    expect(out.reconciliation.status).toBe('matched')
    expect(out.allocation_pct).toBe(50)
    // moomoo reports pl_ratio as a fraction, Ghostfolio as a fraction too;
    // both land in the same list as percents.
    expect(out.positions.find(p => p.source === 'moomoo_live')?.unrealized_pnl_pct).toBeCloseTo(12.5)
    expect(out.positions.find(p => p.source === 'ghostfolio')?.unrealized_pnl_pct).toBeCloseTo(25)
  })

  it('reads the live Ghostfolio shape, where instrument fields sit under assetProfile', async () => {
    // Captured from mhajder/ghostfolio-mcp get_portfolio_holdings on
    // 2026-09-05. The top-level symbol the parser used to require is absent,
    // so every holding was silently dropped: no positions on /portfolio, no
    // allocation buckets, no tracker quantity in holdings_context.
    vi.doMock('../../server/llm/mcp', () => ({
      getGhostfolioStatus: vi.fn(async () => 'ok'),
      callGhostfolioTool: vi.fn(async (name: string) => {
        if (name === 'get_portfolio_holdings') {
          return {
            holdings: [{
              activitiesCount: 34,
              marketPrice: 230.36,
              allocationInPercentage: 0.0637,
              investment: 6755.98,
              netPerformancePercent: 0.6193,
              quantity: 10.0129,
              valueInBaseCurrency: 9319.93,
              assetProfile: {
                assetClass: 'EQUITY', assetSubClass: 'STOCK', currency: 'USD', dataSource: 'YAHOO',
                name: 'NVIDIA Corporation', sectors: [{ name: 'Technology', weight: 1 }], symbol: 'NVDA',
              },
            }],
          }
        }
        if (name === 'get_portfolio_details') {
          return { summary: { totalValueInBaseCurrency: 146_306.76, baseCurrency: 'MYR', cash: 5_482.35 } }
        }
        if (name === 'get_accounts') return { accounts: [{ name: 'Moomoo' }] }
        return null
      }),
    }))
    vi.doMock('../../server/llm/http', () => ({
      getApiClient: () => ({
        listAccounts: vi.fn(async () => [{ acc_id: 'live', trd_env: 'REAL', acc_role: 'OWNER' }]),
        getPortfolio: vi.fn(async () => ({
          cash: 1_118, market_val: 2_306, total_assets: 3_424, currency: 'MYR',
          cash_by_currency: { USD: 1_118 },
          positions: [{ code: 'US.NVDA', qty: 10, cost_price: 167, current_price: 230.6, market_val: 2_306.76, pl_val: 635, pl_ratio: 0.38, currency: 'USD' }],
        })),
      }),
    }))

    const { getFullPortfolio, getHoldingForSymbol } = await import('../../server/lib/holdings')
    const full = await getFullPortfolio()
    expect(full.positions).toHaveLength(1)
    expect(full.positions[0]).toMatchObject({
      symbol: 'NVDA', name: 'NVIDIA Corporation', quantity: 10.0129, market_value: 9319.93,
      asset_class: 'EQUITY', sectors: ['Technology'], currency: 'USD',
    })
    expect(full.positions[0]!.pnl_pct).toBeCloseTo(61.93)
    expect(full.moomoo_live_cash).toEqual({ USD: 1_118 })
    expect(Date.parse(full.fetched_at)).not.toBeNaN()

    const out = await getHoldingForSymbol('US.NVDA')
    expect(out.tracker_quantity).toBeCloseTo(10.0129)
    expect(out.broker_quantity).toBe(10)
    // A fractional dividend-reinvestment sliver is agreement, not a mismatch.
    expect(out.reconciliation.status).toBe('matched')
    expect(out.allocation_pct).toBeCloseTo(6.37, 1)
  })

  it('still flags a whole-share difference as a mismatch', async () => {
    vi.doMock('../../server/llm/mcp', () => ({
      getGhostfolioStatus: vi.fn(async () => 'ok'),
      callGhostfolioTool: vi.fn(async (name: string) => {
        if (name === 'get_portfolio_holdings') {
          return { holdings: [{ quantity: 1010, valueInBaseCurrency: 1, assetProfile: { symbol: 'NVDA' } }] }
        }
        if (name === 'get_portfolio_details') return { summary: { totalValueInBaseCurrency: 1, baseCurrency: 'MYR' } }
        return null
      }),
    }))
    vi.doMock('../../server/llm/http', () => ({
      getApiClient: () => ({
        listAccounts: vi.fn(async () => [{ acc_id: 'live', trd_env: 'REAL', acc_role: 'OWNER' }]),
        getPortfolio: vi.fn(async () => ({
          cash: 0, market_val: 0, total_assets: 0, currency: 'MYR', cash_by_currency: {},
          positions: [{ code: 'US.NVDA', qty: 1000, cost_price: 1, current_price: 1, market_val: 1000, pl_val: 0, pl_ratio: 0, currency: 'USD' }],
        })),
      }),
    }))
    const { getHoldingForSymbol } = await import('../../server/lib/holdings')
    const out = await getHoldingForSymbol('US.NVDA')
    expect(out.reconciliation.status).toBe('mismatch')
    expect(out.reconciliation.quantity_delta).toBe(10)
  })

  it('preserves per-position and cash currency instead of assuming USD', async () => {
    vi.doMock('../../server/llm/mcp', () => ({
      getGhostfolioStatus: vi.fn(async () => 'ok'),
      callGhostfolioTool: vi.fn(async (name: string) => {
        if (name === 'get_portfolio_holdings') {
          return {
            holdings: [{
              symbol: '0700.HK',
              quantity: 100,
              valueInBaseCurrency: 150_000,
              investment: 120_000,
              marketPrice: 320,
              netPerformancePercent: 0.25,
              currency: 'HKD',
            }],
          }
        }
        if (name === 'get_portfolio_details') {
          return { summary: { totalValueInBaseCurrency: 300_000, baseCurrency: 'MYR' } }
        }
        if (name === 'get_accounts') return { accounts: [{ name: 'IBKR' }] }
        return null
      }),
    }))

    vi.doMock('../../server/llm/http', () => ({
      getApiClient: () => ({
        listAccounts: vi.fn(async () => [
          { acc_id: 'live', trd_env: 'REAL', acc_role: 'OWNER' },
          { acc_id: 'paper', trd_env: 'SIMULATE', acc_role: 'OWNER' },
        ]),
        getPortfolio: vi.fn(async ({ trd_env }: { trd_env: 'REAL' | 'SIMULATE' }) => ({
          // Scalar cash/currency is the HKD base-currency aggregate; the
          // native holdings are USD-only (matching the real account shape).
          cash: trd_env === 'REAL' ? 12_806 : 2_000,
          market_val: 32_000,
          total_assets: trd_env === 'REAL' ? 40_000 : 34_000,
          currency: 'HKD',
          cash_by_currency: { USD: trd_env === 'REAL' ? 1_634 : 256 },
          positions: [{
            code: 'HK.00700',
            qty: 100,
            cost_price: 300,
            current_price: 320,
            market_val: 32_000,
            pl_val: 2_000,
            pl_ratio: 0.0667,
            currency: 'HKD',
          }],
        })),
      }),
    }))

    vi.doMock('../../server/lib/yahoo', () => ({
      toYahooSymbol: (symbol: string) => symbol.replace(/^HK\./, '').replace(/^0*/, '0') + '.HK',
    }))

    const { getHoldingForSymbol } = await import('../../server/lib/holdings')
    const out = await getHoldingForSymbol('HK.00700')

    // Every position carries its real currency, not a USD assumption.
    for (const p of out.positions) {
      expect(p.currency).toBeTruthy()
    }
    expect(out.positions.some(p => p.currency === 'HKD')).toBe(true)
    // Cash is reported in the currency actually held (USD), NOT the HKD
    // base/reporting currency — no phantom HKD balance.
    expect(out.cash_live_by_currency).toEqual({ USD: 1_634 })
    expect(out.cash_paper_by_currency).toEqual({ USD: 256 })
    expect(out.cash_live_by_currency.HKD).toBeUndefined()
    // Ghostfolio net worth currency is surfaced.
    expect(out.net_worth_currency).toBe('MYR')
  })

  describe('cash', () => {
    const cashRow = (code: string, value: number) => ({
      quantity: 0, marketPrice: 0, valueInBaseCurrency: value,
      assetProfile: { symbol: code, name: code, currency: code, assetClass: 'LIQUIDITY', assetSubClass: 'CASH', dataSource: 'YAHOO' },
    })
    const billFund = {
      quantity: 10, marketPrice: 100, valueInBaseCurrency: 4_000, investment: 3_900,
      assetProfile: { symbol: 'BILLS', name: 'Bill fund', currency: 'USD', assetClass: 'LIQUIDITY', assetSubClass: 'ETF', dataSource: 'YAHOO' },
    }
    // What Ghostfolio reports with a 3,000 emergency fund set: cash without it.
    const summary = { totalValueInBaseCurrency: 20_000, currentValueInBaseCurrency: 14_500, cash: 3_000, baseCurrency: 'MYR' }

    async function read(holdings: unknown, accounts: unknown, rates: Record<string, number> = {}) {
      vi.doMock('../../server/llm/mcp', () => ({
        getGhostfolioStatus: async () => 'ok',
        callGhostfolioTool: async (name: string) =>
          name === 'get_portfolio_details' ? { summary } : name === 'get_portfolio_holdings' ? holdings : name === 'get_accounts' ? accounts : null,
      }))
      vi.doMock('../../server/llm/http', () => ({ getApiClient: () => ({ listAccounts: async () => [] }) }))
      vi.doMock('../../server/lib/yahoo', () => ({
        toYahooSymbol: (s: string) => s,
        getFxRate: async (from: string) => rates[from] ?? null,
      }))
      return (await import('../../server/lib/holdings')).getFullPortfolio()
    }

    it.each(['EQUITY', 'LIQUIDITY', undefined])('reads a short-term Treasury fund tagged %s as fixed income, and not as cash', async (assetClass) => {
      const sgov = { ...billFund, assetProfile: { ...billFund.assetProfile, symbol: 'SGOV', assetClass } }
      const out = await read({ holdings: [cashRow('USD', 100), sgov] }, null)
      expect(out.positions.map(p => [p.symbol, p.asset_class])).toEqual([['USD', 'LIQUIDITY'], ['SGOV', 'FIXED_INCOME']])
      expect(out.cash_total).toBe(100)
    })

    it('adds up the cash holdings, not the summary that leaves out the emergency fund, and never a fund', async () => {
      const full = await read({ holdings: [cashRow('MYR', 5_500), cashRow('USD', 500), billFund] }, null)
      expect(full.cash_total).toBe(6_000)
      expect(full.positions_value).toBe(14_000)
      expect(full.cash_total! + full.positions_value!).toBe(full.net_worth_total)
    })

    it('uses the account balances, converted, when no holding is cash', async () => {
      const accounts = { accounts: [
        { name: 'Bank', currency: 'MYR', balance: 5_500, valueInBaseCurrency: 5_500 },
        { name: 'Broker', currency: 'USD', balance: 125, valueInBaseCurrency: 14_500 },
        { name: 'Not counted', currency: 'MYR', balance: 9_999, isExcluded: true },
      ] }
      expect((await read({ holdings: [billFund] }, accounts, { USD: 4 })).cash_total).toBe(6_000)
    })

    it('falls back to the summary rather than a partial sum when a balance cannot be converted', async () => {
      const accounts = { accounts: [{ name: 'Bank', currency: 'MYR', balance: 5_500 }, { name: 'Broker', currency: 'USD', balance: 125 }] }
      const full = await read(null, accounts)
      expect(full.cash_total).toBe(3_000)
      expect(full.positions_value).toBe(17_000)
    })
  })

  it('gives the tracker price, average cost and value in one currency', async () => {
    vi.doMock('../../server/llm/mcp', () => ({
      getGhostfolioStatus: async () => 'ok',
      callGhostfolioTool: async (name: string) => name === 'get_portfolio_holdings'
        ? { holdings: [{ quantity: 10, marketPrice: 50, valueInBaseCurrency: 2_000, investment: 1_600, assetProfile: { symbol: 'NVDA', currency: 'USD' } }] }
        : name === 'get_portfolio_details' ? { summary: { totalValueInBaseCurrency: 2_000, baseCurrency: 'MYR' } } : null,
    }))
    vi.doMock('../../server/llm/http', () => ({ getApiClient: () => ({ listAccounts: async () => [] }) }))
    vi.doMock('../../server/lib/yahoo', () => ({ toYahooSymbol: () => 'NVDA' }))
    const { getHoldingForSymbol } = await import('../../server/lib/holdings')
    expect((await getHoldingForSymbol('US.NVDA')).positions[0]).toMatchObject({
      currency: 'MYR', market_value: 2_000, avg_cost: 160, current_price: 200,
      listed_price: 50, listed_currency: 'USD',
    })
  })
})
