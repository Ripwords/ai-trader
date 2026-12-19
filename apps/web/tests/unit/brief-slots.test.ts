import { describe, expect, it } from 'vitest'
import { DEFAULT_BRIEF_SETTINGS as settings, MARKETS } from '../../types/briefs'
import { isInSession, isTradingDay, marketForSymbol, sessionDueTimes } from '../../server/lib/briefs/calendar'
import { planSlots } from '../../server/lib/briefs/slots'

describe('market calendar', () => {
  it('maps holdings and observes lunches, weekends and Tokyo’s extended close', () => {
    expect(['US.X', 'HK.X', 'SG.X', 'MY.X', 'SH.X', 'SZ.X', 'JP.X', 'AU.X'].map(marketForSymbol))
      .toEqual(['US', 'HK', 'SG', 'MY', 'CN', 'CN', 'JP', null])
    expect(MARKETS.map(m => Object.values(sessionDueTimes(m, '2026-03-09')).map(d => d.toISOString().slice(11, 16))))
      .toEqual([
        ['13:50', '16:45', '20:20'], ['01:50', '04:00', '08:20'], ['01:20', '04:00', '09:20'],
        ['01:20', '04:30', '09:20'], ['01:50', '03:30', '07:20'], ['00:20', '02:30', '06:50'],
      ])
    expect(isInSession('MY', new Date('2026-03-09T05:00Z'))).toBe(false)
    expect(isInSession('MY', new Date('2026-03-09T06:30Z'))).toBe(true)
    expect(isInSession('MY', new Date('2026-03-08T06:30Z'))).toBe(false)
    expect(isInSession('US', new Date('2026-03-09T20:00Z'))).toBe(false)
  })

  it('distinguishes a stale index from a failed read in exchange time', () => {
    expect(isTradingDay('US', '2026-03-09', new Date('2026-03-10T00:05Z'))).toBe('yes')
    expect(isTradingDay('US', '2026-03-09', new Date('2026-03-06T20:00Z'))).toBe('no')
    expect(isTradingDay('US', '2026-03-09', null)).toBe('unknown')
  })
})

describe('planSlots', () => {
  it.each(['Asia/Kuala_Lumpur', 'America/New_York', 'Pacific/Auckland'])('plans exactly one week across US spring-forward in %s', zone => {
    const seen = new Map<string, string>()
    for (let minute = 0; minute <= 7 * 24 * 60; minute += 30) {
      const now = new Date(Date.UTC(2026, 2, 5, 0, minute))
      const { due } = planSlots(now, zone, settings, [...MARKETS, 'US'])
      for (const slot of due) {
        const iso = slot.dueAt.toISOString()
        if (iso >= '2026-03-05') seen.set(slot.slotKey, iso.slice(0, 16))
      }
    }
    const expected = new Map<string, string>()
    for (let day = 5; day <= 11; day++) {
      const date = '2026-03-' + String(day).padStart(2, '0')
      const ny = zone === 'America/New_York'
      const ownerDate = ny ? date : '2026-03-' + String(day + 1).padStart(2, '0')
      const morning = ny ? (day < 8 ? '12:30' : '11:30') : zone === 'Pacific/Auckland' ? '18:30' : '23:30'
      expected.set('morning:ALL:' + ownerDate, date + 'T' + morning)
      if (day === 7 || day === 8) continue
      for (const [market, open, midday, close] of [
        ['HK', '01:50', '04:00', '08:20'], ['MY', '01:20', '04:30', '09:20'],
        ['SG', '01:20', '04:00', '09:20'], ['CN', '01:50', '03:30', '07:20'], ['JP', '00:20', '02:30', '06:50'],
      ]) {
        expected.set(`market_open:${market}:${date}`, date + 'T' + open)
        expected.set(`midday:${market}:${date}`, date + 'T' + midday)
        expected.set(`market_close:${market}:${date}`, date + 'T' + close)
      }
      expected.set('market_open:US:' + date, date + (day < 8 ? 'T14:50' : 'T13:50'))
      expected.set('midday:US:' + date, date + (day < 8 ? 'T17:45' : 'T16:45'))
      expected.set('market_close:US:' + date, date + (day < 8 ? 'T21:20' : 'T20:20'))
    }
    expect(seen).toEqual(expected)
  }, 15000)

  it('shifts a gap to the first valid minute and takes the earlier repeated minute', () => {
    const morning = (at: string, morningTime: string, zone = 'America/New_York') =>
      planSlots(new Date(at), zone, { ...settings, morningTime }, []).due[0]?.dueAt.toISOString()
    expect(morning('2026-03-08T07:00Z', '02:30')).toBe('2026-03-08T07:00:00.000Z')
    expect(morning('2026-11-01T06:40Z', '01:30')).toBe('2026-11-01T05:30:00.000Z')
    expect(morning('2026-04-04T14:00Z', '02:30', 'Pacific/Auckland')).toBe('2026-04-04T13:30:00.000Z')
    expect(morning('2026-03-09T00:10Z', '23:30', 'UTC')).toBe('2026-03-08T23:30:00.000Z')
  })

  it('expires open at 45 minutes, morning at four hours and close at six, respecting overrides', () => {
    const slots = (time: string) => planSlots(new Date(time), 'UTC', { ...settings, markets: ['US'] }, ['HK'])
    expect(slots('2026-03-09T14:35Z').expired.map(s => s.kind)).toEqual(['morning', 'market_open'])
    expect(slots('2026-03-10T02:19Z').due[0]?.slotKey).toBe('market_close:US:2026-03-09')
    expect(slots('2026-03-10T02:20Z').expired.map(s => s.kind)).toContain('market_close')
    expect(planSlots(new Date(), 'UTC', { ...settings, enabled: false }, ['US'])).toEqual({ due: [], expired: [] })
  })
})

it.each([
  ['UTC', '00:15', '2026-03-08T00:15Z'],
  ['America/New_York', '02:30', '2026-03-08T07:00Z'],
  ['America/New_York', '01:30', '2026-11-01T05:30Z'],
])('writes 45 real minutes early for %s at %s and expires from delivery', (zone, morningTime, iso) => {
  const dueAt = new Date(iso)
  const plan = (minutes: number) => planSlots(new Date(+dueAt + minutes * 60000), zone, { ...settings, morningTime }, [])
  expect(plan(-46).due).toEqual([])
  expect(plan(-45).due).toMatchObject([{ dueAt, localDate: iso.slice(0, 10) }])
  expect(plan(239).due).toMatchObject([{ dueAt }])
  expect(plan(240).expired).toMatchObject([{ dueAt }])
})
