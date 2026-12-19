import { getApiClient } from '../llm/http'
import type { Portfolio, Snapshot } from '../llm/http'
import { snapshotWithFallback, type YahooSnapshot } from './market-fallback'

export interface BrokerSnapshot extends Snapshot {
  quoteTime?: string | null
  lotSize?: number | null
}

/**
 * The INVESTMENTS layer: what the user actually owns on Moomoo live.
 *
 * This is deliberately separate from the NET WORTH layer (Ghostfolio, see
 * holdings.ts / portfolio-history.ts). Ghostfolio tracks total net worth
 * including cash and non-investment accounts, and it also mirrors the Moomoo
 * account — so the two overlap by design and must never be summed, and a
 * net-worth delta must never be presented as investment performance.
 *
 * Every unqualified "how is my portfolio doing" question resolves here.
 */

/**
 * Currency the blended totals are expressed in. Shares MOOMOO_REPORT_CURRENCY
 * with the Python side so both layers report the same unit; the default here
 * matches the adapter's default rather than moomoo's HKD.
 */
const REPORTING_CURRENCY = (process.env.MOOMOO_REPORT_CURRENCY || 'MYR').toUpperCase()

export interface InvestmentPosition {
  symbol: string
  qty: number
  /** Native settlement currency (USD / HKD / …). null when the broker omits it. */
  currency: string | null
  last_price: number
  quote_time: string | null
  /** Previous close from the quote snapshot. null when the quote was unavailable. */
  prev_close: number | null
  /** Market value in the position's native currency. */
  market_value: number
  day_change_value: number | null
  day_change_pct: number | null
  cost_price: number
  cost_basis: number
  unrealized_pl: number
  unrealized_pl_pct: number
  /** Share of the FX-normalised total. null when FX was unavailable. */
  weight_pct: number | null
}

export interface CurrencyTotals {
  currency: string
  market_value: number
  day_change_value: number | null
  day_change_pct: number | null
  unrealized_pl: number
}

export interface InvestmentPortfolio {
  source: 'moomoo_live'
  status: 'ok' | 'no_positions' | 'unavailable'
  as_of: string
  /** acc_ids that actually contributed data. */
  accounts: string[]
  /** Live acc_ids whose read failed; their holdings are missing from the totals. */
  unread_accounts: string[]
  reporting_currency: string
  positions: InvestmentPosition[]
  by_currency: CurrencyTotals[]
  total_market_value_reporting: number | null
  total_day_change_reporting: number | null
  /**
   * FX-weighted blend over the positions that HAVE a previous close —
   * comparable to an index move. Not every holding is quotable (a market the
   * account lacks data entitlement for, e.g. MY listings), and letting one
   * such position null the whole figure would make the headline number
   * useless. Always read alongside day_change_coverage_pct.
   */
  total_day_change_pct: number | null
  /**
   * Share of FX-normalised market value that had a previous close. 100 means
   * the day change covers everything; below that, day_change_missing_symbols
   * names what is excluded and the answer must say so.
   */
  day_change_coverage_pct: number | null
  day_change_missing_symbols: string[]
  total_unrealized_pl_reporting: number | null
  /**
   * Total cost basis in the reporting currency. Carried so downstream history
   * can tell a price move apart from a deposit or a new buy — market value
   * alone cannot, and calling a deposit "performance" is the same class of
   * error as calling a net-worth delta portfolio performance.
   */
  total_cost_basis_reporting: number | null
  cash_by_currency: Record<string, number>
  caveats: string[]
}

const UNKNOWN_CURRENCY = 'UNKNOWN'

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function empty(status: InvestmentPortfolio['status'], caveats: string[]): InvestmentPortfolio {
  return {
    source: 'moomoo_live',
    status,
    as_of: new Date().toISOString(),
    accounts: [],
    unread_accounts: [],
    reporting_currency: REPORTING_CURRENCY,
    positions: [],
    by_currency: [],
    total_market_value_reporting: null,
    total_day_change_reporting: null,
    total_day_change_pct: null,
    day_change_coverage_pct: null,
    day_change_missing_symbols: [],
    total_unrealized_pl_reporting: null,
    total_cost_basis_reporting: null,
    cash_by_currency: {},
    caveats,
  }
}

interface MergedPosition {
  symbol: string
  currency: string | null
  qty: number
  costTotal: number
  marketValue: number
  unrealizedPl: number
  lastPrice: number
}

/**
 * Merge the same symbol held across several accounts into one line. Quantity
 * is summed and cost is quantity-weighted, so the reported average cost is the
 * blended basis rather than whichever account happened to be read last.
 */
function mergePositions(portfolios: Portfolio[]): MergedPosition[] {
  const bySymbol = new Map<string, MergedPosition>()
  for (const p of portfolios) {
    for (const raw of p.positions ?? []) {
      const symbol = raw.code
      const existing = bySymbol.get(symbol)
      const qty = raw.qty || 0
      if (existing) {
        existing.qty += qty
        existing.costTotal += (raw.cost_price || 0) * qty
        existing.marketValue += raw.market_val || 0
        existing.unrealizedPl += raw.pl_val || 0
        existing.lastPrice = raw.current_price || existing.lastPrice
        existing.currency = existing.currency ?? raw.currency ?? null
      } else {
        bySymbol.set(symbol, {
          symbol,
          currency: raw.currency ?? null,
          qty,
          costTotal: (raw.cost_price || 0) * qty,
          marketValue: raw.market_val || 0,
          unrealizedPl: raw.pl_val || 0,
          lastPrice: raw.current_price || 0,
        })
      }
    }
  }
  return [...bySymbol.values()]
}

function mergeCash(portfolios: Portfolio[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const p of portfolios) {
    for (const [ccy, amount] of Object.entries(p.cash_by_currency ?? {})) {
      if (!amount) continue
      out[ccy] = (out[ccy] ?? 0) + amount
    }
  }
  return out
}

export async function getInvestmentPortfolio(): Promise<InvestmentPortfolio> {
  const caveats: string[] = []
  const client = getApiClient()

  let accounts
  try {
    accounts = await client.listAccounts()
  } catch (err) {
    return empty('unavailable', [
      `Could not reach the moomoo live account: ${errMessage(err)}.`,
    ])
  }

  // The investments layer is live money only. Paper is a different thing and
  // IPO accounts refuse portfolio queries.
  const live = (accounts ?? []).filter(a => a.trd_env === 'REAL' && a.acc_role !== 'IPO')
  if (live.length === 0) {
    return empty('unavailable', [
      'No usable moomoo live (REAL, non-IPO) account is available, so the investments layer cannot be read. Do not substitute net worth for this.',
    ])
  }

  const settled = await Promise.allSettled(
    live.map(a => client.getPortfolio({ acc_id: a.acc_id, trd_env: 'REAL' })),
  )
  const portfolios: Portfolio[] = []
  const usedAccounts: string[] = []
  const unreadAccounts: string[] = []
  settled.forEach((res, i) => {
    const accId = live[i]!.acc_id
    if (res.status === 'fulfilled') {
      portfolios.push(res.value)
      usedAccounts.push(accId)
    } else {
      unreadAccounts.push(accId)
      caveats.push(`Account ${accId} could not be read: ${errMessage(res.reason)}.`)
    }
  })

  if (portfolios.length === 0) {
    return empty('unavailable', [
      ...caveats,
      'Every moomoo live account failed to read, so the investments layer is unavailable. Do not substitute net worth for this.',
    ])
  }

  const cash_by_currency = mergeCash(portfolios)
  const merged = mergePositions(portfolios)

  if (merged.length === 0) {
    return {
      ...empty('no_positions', caveats),
      accounts: usedAccounts,
      unread_accounts: unreadAccounts,
      cash_by_currency,
    }
  }

  const snaps = await Promise.allSettled(
    merged.map(m => snapshotWithFallback(client, { code: m.symbol })),
  )
  const positions: InvestmentPosition[] = merged.map((m, i) => {
    const result = snaps[i]!
    const snap: BrokerSnapshot | YahooSnapshot | null = result.status === 'fulfilled' ? result.value : null
    const prevClose = snap?.prevClosePrice
    const prevValue = prevClose != null && Number.isFinite(prevClose) && prevClose > 0 ? prevClose * m.qty : null
    if (prevValue == null) {
      caveats.push(
        `No previous close for ${m.symbol}, so its day change is unknown${
          result.status === 'rejected' ? `: ${errMessage(result.reason)}` : ''
        }.`,
      )
    }
    const tolerance = m.lastPrice * 0.005
    const matches = snap && m.lastPrice > 0 && Number.isFinite(snap.lastPrice)
      && snap.lastPrice >= m.lastPrice - tolerance && snap.lastPrice <= m.lastPrice + tolerance
    const dayChangeValue = prevValue != null ? m.marketValue - prevValue : null
    const costPrice = m.qty > 0 ? m.costTotal / m.qty : 0
    return {
      symbol: m.symbol,
      qty: m.qty,
      currency: m.currency,
      last_price: m.lastPrice,
      quote_time: matches ? ('source' in snap ? snap.updateTime : snap.quoteTime ?? null) : null,
      prev_close: prevClose != null && prevClose > 0 ? prevClose : null,
      market_value: m.marketValue,
      day_change_value: dayChangeValue,
      day_change_pct: dayChangeValue != null && prevValue ? (dayChangeValue / prevValue) * 100 : null,
      cost_price: costPrice,
      cost_basis: m.costTotal,
      unrealized_pl: m.unrealizedPl,
      unrealized_pl_pct: m.costTotal ? (m.unrealizedPl / m.costTotal) * 100 : 0,
      weight_pct: null, // filled in below, once FX is known
    }
  })

  // --- Per-currency buckets. Native amounts are only ever added to amounts in
  // the same currency; the cross-currency blend happens once, below, via FX.
  // `covered` tracks the subset with a known previous close. A holding in a
  // market the account has no quote entitlement for (e.g. MY listings) has no
  // baseline, and excluding only that holding beats nulling the whole figure.
  const buckets = new Map<string, {
    mv: number; day: number; prev: number; covered: number; pl: number; cost: number
  }>()
  const missingBaseline: string[] = []
  for (const p of positions) {
    const key = p.currency ?? UNKNOWN_CURRENCY
    const b = buckets.get(key) ?? { mv: 0, day: 0, prev: 0, covered: 0, pl: 0, cost: 0 }
    b.mv += p.market_value
    b.pl += p.unrealized_pl
    b.cost += p.cost_basis
    if (p.day_change_value == null) {
      missingBaseline.push(p.symbol)
    } else {
      b.day += p.day_change_value
      b.prev += p.market_value - p.day_change_value
      b.covered += p.market_value
    }
    buckets.set(key, b)
  }

  const by_currency: CurrencyTotals[] = [...buckets.entries()].map(([currency, b]) => ({
    currency,
    market_value: b.mv,
    day_change_value: b.covered > 0 ? b.day : null,
    day_change_pct: b.covered > 0 && b.prev > 0 ? (b.day / b.prev) * 100 : null,
    unrealized_pl: b.pl,
  }))

  // --- FX blend into the reporting currency.
  const { getFxRate } = await import('./yahoo')
  const rates = new Map<string, number | null>()
  await Promise.all(
    [...buckets.keys()].map(async (ccy) => {
      if (ccy === UNKNOWN_CURRENCY) {
        rates.set(ccy, null)
        return
      }
      try {
        rates.set(ccy, await getFxRate(ccy, REPORTING_CURRENCY))
      } catch {
        rates.set(ccy, null)
      }
    }),
  )

  let totalMv = 0
  let totalDay = 0
  let totalPrev = 0
  let totalPl = 0
  let totalCost = 0
  let coveredMv = 0
  let fxComplete = true
  for (const [ccy, b] of buckets.entries()) {
    const rate = rates.get(ccy) ?? null
    if (rate == null) {
      fxComplete = false
      caveats.push(
        ccy === UNKNOWN_CURRENCY
          ? 'Some positions have no settlement currency, so they cannot be converted into the reporting currency.'
          : `No ${ccy}→${REPORTING_CURRENCY} FX rate available, so ${ccy} holdings are excluded from the combined total.`,
      )
      continue
    }
    totalMv += b.mv * rate
    totalPl += b.pl * rate
    totalCost += b.cost * rate
    totalDay += b.day * rate
    totalPrev += b.prev * rate
    coveredMv += b.covered * rate
  }

  if (fxComplete) {
    const denominator = totalMv || 1
    for (const p of positions) {
      const rate = rates.get(p.currency ?? UNKNOWN_CURRENCY) ?? null
      p.weight_pct = rate == null ? null : ((p.market_value * rate) / denominator) * 100
    }
  }

  const blendedDayKnown = fxComplete && totalPrev > 0
  const coveragePct = fxComplete && totalMv > 0 ? (coveredMv / totalMv) * 100 : null
  if (missingBaseline.length > 0 && coveragePct != null && coveragePct > 0) {
    caveats.push(
      `The day change covers ${coveragePct.toFixed(1)}% of market value; `
      + `${missingBaseline.join(', ')} had no previous close and ${missingBaseline.length === 1 ? 'is' : 'are'} excluded from it. `
      + 'State this when quoting the day change.',
    )
  }

  return {
    source: 'moomoo_live',
    status: 'ok',
    as_of: new Date().toISOString(),
    accounts: usedAccounts,
    unread_accounts: unreadAccounts,
    reporting_currency: REPORTING_CURRENCY,
    positions,
    by_currency,
    total_market_value_reporting: fxComplete ? totalMv : null,
    total_day_change_reporting: blendedDayKnown ? totalDay : null,
    total_day_change_pct: blendedDayKnown ? (totalDay / totalPrev) * 100 : null,
    day_change_coverage_pct: coveragePct,
    day_change_missing_symbols: missingBaseline,
    total_unrealized_pl_reporting: fxComplete ? totalPl : null,
    total_cost_basis_reporting: fxComplete ? totalCost : null,
    cash_by_currency,
    caveats,
  }
}
