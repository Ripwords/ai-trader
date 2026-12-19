import type { BriefSettings, BriefSlot, Market } from '../../../types/briefs'
import { utcToZonedLocal, zonedLocalToUtc } from '../../../types/zoned-time'
import { isWeekday, SESSIONS, sessionDueTimes } from './calendar'

export const MORNING_LEAD_MS = 45 * 60_000
export const EXPIRY_MINUTES = { morning: 240, market_open: 45, midday: 45, market_close: 360 }

export interface SlotPlan {
  due: BriefSlot[]
  expired: BriefSlot[]
}

function previousDate(date: string): string {
  return new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10)
}

function morningDue(date: string, time: string, zone: string): Date {
  const local = `${date}T${time}`
  // Yesterday's offset selects the first occurrence in a fold. In a gap,
  // walk back from the overshoot to the first minute after the clock jump.
  const early = new Date(zonedLocalToUtc(`${previousDate(date)}T${time}`, zone)!.getTime() + 86_400_000)
  const actual = utcToZonedLocal(early, zone)
  if (actual === local) return early
  const normal = zonedLocalToUtc(local, zone)!
  if (utcToZonedLocal(normal, zone) === local) return normal
  while (utcToZonedLocal(new Date(early.getTime() - 60_000), zone) >= local) {
    early.setTime(early.getTime() - 60_000)
  }
  return early
}

export function planSlots(now: Date, ownerZone: string, settings: BriefSettings, held: Market[]): SlotPlan {
  const plan: SlotPlan = { due: [], expired: [] }
  if (!settings.enabled) return plan
  function add(kind: keyof typeof EXPIRY_MINUTES, market: Market | null, localDate: string, dueAt: Date) {
    if (!settings.kinds[kind] || +dueAt > +now + (kind === 'morning' ? MORNING_LEAD_MS : 0)) return
    const slotKey = `${kind}:${market ?? 'ALL'}:${localDate}`
    const expired = now.getTime() >= dueAt.getTime() + EXPIRY_MINUTES[kind] * 60_000
    plan[expired ? 'expired' : 'due'].push({ kind, market, localDate, dueAt, slotKey })
  }

  if (settings.kinds.morning) {
    const today = utcToZonedLocal(now, ownerZone).slice(0, 10)
    const due = morningDue(today, settings.morningTime, ownerZone)
    if (due > now) {
      const yesterday = previousDate(today)
      const prior = morningDue(yesterday, settings.morningTime, ownerZone)
      if (now.getTime() - prior.getTime() < EXPIRY_MINUTES.morning * 60_000) add('morning', null, yesterday, prior)
    }
    add('morning', null, today, due)
    const next = utcToZonedLocal(new Date(+now + MORNING_LEAD_MS), ownerZone).slice(0, 10)
    if (next !== today) add('morning', null, next, morningDue(next, settings.morningTime, ownerZone))
  }
  for (const market of new Set(settings.markets ?? held)) {
    const date = utcToZonedLocal(now, SESSIONS[market].zone).slice(0, 10)
    if (!isWeekday(date)) continue
    const times = sessionDueTimes(market, date)
    for (const kind of ['market_open', 'midday', 'market_close'] as const) add(kind, market, date, times[kind])
  }
  return plan
}
