import type { BriefSlot, Market } from '../../../types/briefs'
import { utcToZonedLocal, zonedLocalToUtc } from '../../../types/zoned-time'

interface Session {
  zone: string
  open: string
  lunch?: [string, string]
  close: string
}

export const SESSIONS: Record<Market, Session> = {
  US: { zone: 'America/New_York', open: '09:30', close: '16:00' },
  HK: { zone: 'Asia/Hong_Kong', open: '09:30', lunch: ['12:00', '13:00'], close: '16:00' },
  SG: { zone: 'Asia/Singapore', open: '09:00', lunch: ['12:00', '13:00'], close: '17:00' },
  MY: { zone: 'Asia/Kuala_Lumpur', open: '09:00', lunch: ['12:30', '14:30'], close: '17:00' },
  CN: { zone: 'Asia/Shanghai', open: '09:30', lunch: ['11:30', '13:00'], close: '15:00' },
  JP: { zone: 'Asia/Tokyo', open: '09:00', lunch: ['11:30', '12:30'], close: '15:30' },
}

/** The Yahoo index whose last update shows when each market really traded. */
export const MARKET_INDEX: Record<Market, string> = {
  US: '^GSPC', HK: '^HSI', SG: '^STI', MY: '^KLSE', CN: '000300.SS', JP: '^N225',
}

export function marketForSymbol(symbol: string): Market | null {
  const prefix = symbol.split('.')[0]
  switch (prefix) {
    case 'SH': case 'SZ': return 'CN'
    case 'US': case 'HK': case 'SG': case 'MY': case 'JP': return prefix
    default: return null
  }
}

export function isWeekday(date: string): boolean {
  const day = new Date(date).getUTCDay()
  return day > 0 && day < 6
}

export function isWeekendBrief({ kind, localDate }: Pick<BriefSlot, 'kind' | 'localDate'>): boolean {
  return kind === 'morning' && !isWeekday(localDate)
}

export function sessionDueTimes(market: Market, date: string) {
  const { zone, open, lunch, close } = SESSIONS[market]
  const at = (time: string) => zonedLocalToUtc(`${date}T${time}`, zone)!.getTime()
  const start = at(open)
  const end = at(close)
  return {
    market_open: new Date(start + 20 * 60_000),
    midday: new Date(lunch ? at(lunch[0]) : (start + end) / 2),
    market_close: new Date(end + 20 * 60_000),
  }
}

export function isInSession(market: Market, now: Date): boolean {
  const { zone, open, lunch, close } = SESSIONS[market]
  const local = utcToZonedLocal(now, zone)
  const time = local.slice(11)
  return isWeekday(local.slice(0, 10)) && time >= open && time < close
    && (!lunch || time < lunch[0] || time >= lunch[1])
}

export function isTradingDay(market: Market, date: string, indexTime: Date | null): 'yes' | 'no' | 'unknown' {
  if (!isWeekday(date)) return 'no'
  if (!indexTime || !Number.isFinite(indexTime.getTime())) return 'unknown'
  return utcToZonedLocal(indexTime, SESSIONS[market].zone).slice(0, 10) === date ? 'yes' : 'no'
}
