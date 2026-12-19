import type { PositionFacts } from '../../../types/briefs'
import { zonedLocalToUtc } from '../../../types/zoned-time'
import type { Fill } from '../../llm/http'
import { marketForSymbol, SESSIONS } from './calendar'
import { symbolKey } from './listing'

export type Trade = Pick<Fill, 'code' | 'side' | 'qty' | 'fill_at'>

export function boardLot(symbol: string, lot?: number | null) {
  return lot ?? (symbol.startsWith('US.') ? 1 : symbol.startsWith('MY.') ? 100 : null)
}

export function saleShares(held: number, lot: number, trim: boolean, sellable = held): number {
  const shares = Math.min(sellable, trim ? held / 3 : held)
  return Math.floor(shares / lot) * lot
}

export interface PositionEvidence {
  facts: PositionFacts
  lastSaleAt: number | null
  text: string
}

interface DailyTrade {
  at: number
  date: string
  side: Trade['side']
  shares: number
}

// OpenD can give a wall-clock time without an offset. An unknown time cannot prove same-day news came later.
function fillTime(symbol: string, stamp: string): number {
  if (/(Z|[+-]\d\d:\d\d)$/.test(stamp)) return Date.parse(stamp)
  const market = marketForSymbol(symbol)
  const minute = market && zonedLocalToUtc(stamp.slice(0, 16), SESSIONS[market].zone)
  return minute ? minute.getTime() + Number(stamp.slice(17) || 0) * 1000 : NaN
}

/** Split fills and multiple accounts can describe one decision. */
export function tradesBySymbol(fills: Trade[], start: string, end: string) {
  const daily = new Map<string, DailyTrade[] | null>()
  for (const fill of fills) {
    const date = fill.fill_at.slice(0, 10)
    if (date < start || date > end) continue
    const symbol = symbolKey(fill.code)
    if (!Number.isFinite(fill.qty) || fill.qty <= 0) {
      daily.set(symbol, null)
      continue
    }
    const trades = daily.get(symbol)
    if (trades === null) continue
    const same = trades?.find(t => t.date === date && t.side === fill.side)
    const at = fillTime(symbol, fill.fill_at)
    if (same) {
      same.shares += fill.qty
      same.at = Math.max(same.at, at)
    }
    else daily.set(symbol, [...(trades ?? []), { date, side: fill.side, shares: fill.qty, at }])
  }
  for (const trades of daily.values()) trades?.sort((a, b) => b.date.localeCompare(a.date))
  return daily
}

export function describeTrades(held: number, lot: number | null, trades: DailyTrade[] | null): PositionEvidence {
  const sale = trades?.find(t => t.side === 'SELL')
  const facts: PositionFacts = {
    held, trimShares: lot ? saleShares(held, lot, true) || null : null,
    salesRead: trades !== null, lastSale: sale ? { date: sale.date, shares: sale.shares } : null,
  }
  const size = !lot ? 'lot size unknown, so a trim cannot be sized'
    : facts.trimShares ? `a trim would sell ${facts.trimShares} of ${held} shares`
      : held <= lot ? 'too small to trim: a sale closes the position'
        : `too small to trim: the smallest sale is ${lot} of ${held} shares`
  const history = trades === null ? 'trade history unavailable'
    : trades.map(t => `${t.side === 'BUY' ? 'bought' : 'sold'} ${t.shares} share${t.shares === 1 ? '' : 's'} on ${t.date}`).join(', ') || 'no trades in the last 90 days'
  return { facts, lastSaleAt: sale && Number.isFinite(sale.at) ? sale.at : null, text: `${size}; ${history}` }
}
