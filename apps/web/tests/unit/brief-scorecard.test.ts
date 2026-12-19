import { describe, expect, it, vi } from 'vitest'
import { createFakeDb } from './support/fake-db'
import {
  benchmarkForSymbol, gradeCall, gradeMaturedCalls, summarizeScorecard, type DailyClose,
} from '../../server/lib/briefs/scorecard'

const chart = vi.hoisted(() => vi.fn())
vi.mock('yahoo-finance2', () => ({
  default: class {
    chart = chart
  },
}))
let fake = createFakeDb()
vi.mock('../../db/client', () => ({ getDb: () => fake.db }))

const call = {
  id: 'call', symbol: 'US.X', action: 'buy' as const, priceAtCall: 100, benchmarkAtCall: 200, benchmarkSymbol: 'SPY',
  qty: 10, currency: 'USD', createdAt: new Date('2026-01-02T20:59Z'),
}
function closes(entry: number, close: number, count = 20): DailyClose[] {
  const rows: DailyClose[] = [{ time: '2026-01-02', close: entry }]
  const date = new Date('2026-01-05T00:00Z')
  while (rows.length <= count) {
    if (date.getUTCDay() % 6 !== 0) rows.push({ time: date.toISOString().slice(0, 10), close })
    date.setUTCDate(date.getUTCDate() + 1)
  }
  return rows
}
const now = new Date('2026-12-19T00:00Z')

describe('advice grading', () => {
  it('uses the listing benchmark', () => {
    expect(['US.X', 'HK.X', 'MY.X', 'SG.X', 'SH.X', 'SZ.X', 'JP.X'].map(benchmarkForSymbol))
      .toEqual(['SPY', '2800.HK', '0820EA.KL', 'ES3.SI', '510300.SS', '510300.SS', '1306.T'])
  })

  it('grades 110/100 vs 210/200 as +5 pp, 100/100 as -5 pp and 107/100 as exactly +2 pp', () => {
    const grade = (price: number) => gradeCall(call, closes(100, price), closes(200, 210), now)[0]
    expect(grade(110)).toEqual({
      callId: 'call', horizon: 20, gradedOn: '2026-01-30', symbolReturnPct: 10, benchmarkReturnPct: 5, outcome: 'right',
    })
    expect(grade(100)?.outcome).toBe('wrong')
    expect(grade(107)?.outcome).toBe('flat')
    expect(grade(103)?.outcome).toBe('flat')
  })

  it('uses adjusted entries for a 2-for-1 split and a benchmark dividend', () => {
    const stock = closes(50, 55)
    const index = closes(198, 198)
    expect(gradeCall(call, stock, index, now)[0]).toMatchObject({
      symbolReturnPct: 10, benchmarkReturnPct: 0, outcome: 'right',
    })
    const unpriced = { ...call, priceAtCall: null, benchmarkAtCall: null }
    expect(gradeCall(unpriced, stock, index, now)).toEqual(gradeCall(call, stock, index, now))
  })

  it('enters at the first New York close strictly after the call and counts from there', () => {
    const stock = closes(100, 110, 21)
    const index = closes(200, 210, 21)
    const grade = (time: string) => gradeCall({
      ...call, createdAt: new Date(`2026-01-02T${time}Z`),
    }, stock, index, now)[0]
    expect(grade('20:59')).toMatchObject({ gradedOn: '2026-01-30', symbolReturnPct: 10, benchmarkReturnPct: 5 })
    expect(grade('21:01')).toMatchObject({ gradedOn: '2026-02-02', symbolReturnPct: 0, benchmarkReturnPct: 0 })
    expect(grade('21:00')).toEqual(grade('21:01'))
  })

  it('reverses sales and applies asymmetric hold thresholds', () => {
    const outcome = (action: 'trim' | 'sell' | 'hold', price: number) =>
      gradeCall({ ...call, action }, closes(100, price), closes(200, 210), now)[0]?.outcome
    expect(outcome('sell', 110)).toBe('wrong')
    expect(outcome('trim', 100)).toBe('right')
    expect(outcome('hold', 103)).toBe('right')
    expect(outcome('hold', 95)).toBe('flat')
    expect(outcome('hold', 94)).toBe('wrong')
  })

  it('leaves unfinished, missing and no-view calls ungraded, never moving a missing target forward', () => {
    const stock = closes(100, 110, 21)
    const index = closes(200, 210, 21)
    expect(gradeCall(call, stock, index, new Date('2026-01-30T17:00Z'))).toEqual([])
    expect(gradeCall(call, stock.slice(0, 20), index.slice(0, 20), now)).toEqual([])
    expect(gradeCall(call, stock.filter((_, i) => i !== 20), index, now)).toEqual([])
    expect(gradeCall(call, stock, index.filter((_, i) => i !== 20), now)).toEqual([])
    expect(gradeCall(call, stock.slice(1), index, now)).toEqual([])
    expect(gradeCall(call, stock, index.slice(1), now)).toEqual([])
    expect(gradeCall({ ...call, action: 'no_view' }, stock, index, now)).toEqual([])
    stock[0]!.close = null
    expect(gradeCall(call, stock, index, now)).toEqual([])
  })

  it('counts only final outcomes, hides small-sample rates and values sized sales in their own currency', () => {
    const grades = gradeCall(call, closes(100, 110, 126), closes(200, 210, 126), now)
    expect(grades.map(g => g.horizon)).toEqual([20, 63, 126])
    const rows = Array.from({ length: 30 }, (_, i) => ({ ...call, ...grades[2]!, callId: String(i) }))
    const small = summarizeScorecard([...rows.slice(1), { ...call, ...grades[0]! }])
    expect(small.total).toBe(29)
    expect(small.ratePct).toBeNull()
    const summary = summarizeScorecard([...rows, { ...call, ...grades[2]!, action: 'sell', outcome: 'wrong' }])
    expect(summary.ratePct).toBeCloseTo(100 * 30 / 31)
    expect(summary.byAction.buy?.right).toBe(30)
    expect(summary.byAction.sell?.ratePct).toBeNull()
    expect(summary.sizedCalls.at(-1)).toMatchObject({ callId: 'call', value: -100, currency: 'USD' })
  })

  it('reads adjusted daily closes and leaves a missing adjustment ungraded even when a raw price exists', async () => {
    fake = createFakeDb(table => table === 'advice_calls' ? [call] : [])
    chart.mockImplementation(async (symbol: string) => ({
      quotes: (symbol === 'SPY' ? closes(200, 210, 63) : closes(100, 110, 63)).map(({ time, close }, i) => ({
        date: new Date(time), close: 5, adjclose: i === 20 ? null : close,
      })),
    }))
    await gradeMaturedCalls(now)
    expect(chart).toHaveBeenCalledWith('X', { period1: new Date('2026-01-01T20:59Z'), interval: '1d' })
    expect(fake.inserts).toEqual([{ table: 'advice_grades', values: expect.objectContaining({ horizon: 63, outcome: 'right' }) }])
  })

  it('grades superseded calls and skips existing horizons', async () => {
    fake = createFakeDb(table => table === 'advice_calls' ? [{ ...call, supersededAt: now }] : [{ callId: call.id, horizon: 20 }])
    const read = vi.fn(async (symbol: string) => (symbol === 'SPY' ? closes(200, 210, 63) : closes(100, 110, 63)))
    await gradeMaturedCalls(now, read)
    expect(fake.inserts).toEqual([{ table: 'advice_grades', values: expect.objectContaining({ horizon: 63, outcome: 'right' }) }])
  })
})
