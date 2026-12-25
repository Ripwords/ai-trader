import { describe, expect, it, vi } from 'vitest'
import { createFakeDb } from './support/fake-db'
import {
  benchmarkForSymbol, getScorecard, gradeCall, gradeMaturedCalls, summarizeScorecard, type DailyClose,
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
      callId: 'call', horizon: 20, gradedOn: '2026-01-30', symbolReturnPct: 10, benchmarkReturnPct: 5, outcome: 'right', entryPrice: null,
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

  it('leaves unfinished and no-view calls ungraded', () => {
    const stock = closes(100, 110, 21)
    const index = closes(200, 210, 21)
    expect(gradeCall(call, stock, index, new Date('2026-01-30T17:00Z'))).toEqual([])
    expect(gradeCall(call, stock.slice(0, 20), index.slice(0, 20), now)).toEqual([])
    expect(gradeCall({ ...call, action: 'no_view' }, stock, index, now)).toEqual([])
  })

  it('uses each last valid close up to five sessions back without moving the horizon', () => {
    const stock = closes(100, 110, 63)
    const index = closes(200, 210, 63)
    for (let i = 16; i <= 20; i++) stock[i]!.close = null
    index[20]!.close = 0
    stock[21]!.close = 50
    index[21]!.close = 300
    expect(gradeCall(call, stock, index, now)[0]).toMatchObject({
      gradedOn: '2026-01-30', symbolReturnPct: 10, benchmarkReturnPct: 5,
    })
    stock[15]!.close = NaN
    expect(gradeCall(call, stock, index, now).map(g => g.horizon)).toEqual([63])
  })

  it('starts the horizon at the first pair within five sessions, excluding pre-call prices', () => {
    const stock = closes(100, 110, 26)
    const index = closes(200, 210, 26)
    const late = index.slice(5)
    late[0]!.close = 200
    late.unshift({ time: '2026-01-01', close: 10 })
    for (let i = 1; i <= 5; i++) stock[i]!.close = null
    expect(gradeCall(call, stock, late, now)).toEqual([expect.objectContaining({
      gradedOn: stock[25]!.time, symbolReturnPct: 10, benchmarkReturnPct: 5,
    })])
    expect(gradeCall(call, stock, index.slice(6), now)).toEqual([])
  })

  it('counts only final outcomes, hides small-sample rates and values sized sales in their own currency', () => {
    const grades = gradeCall(call, closes(100, 110, 126), closes(200, 210, 126), now)
    expect(grades.map(g => g.horizon)).toEqual([20, 63, 126])
    const rows = Array.from({ length: 30 }, (_, i) => ({
      ...call, ...grades[2]!, entryPrice: 100, callId: String(i), createdAt: new Date(+call.createdAt + (i % 10) * 86_400_000),
    }))
    const small = summarizeScorecard([...rows.slice(1), { ...call, ...grades[0]! }])
    expect(small.total).toBe(29)
    expect(small.ratePct).toBeNull()
    const summary = summarizeScorecard([...rows, { ...call, ...grades[2]!, entryPrice: 100, action: 'sell', outcome: 'wrong' }])
    expect(summary.ratePct).toBeCloseTo(100 * 30 / 31)
    expect(summary.byAction.buy?.right).toBe(30)
    expect(summary.byAction.sell?.ratePct).toBeNull()
    expect(summary.sizedCalls.at(-1)).toMatchObject({ callId: 'call', value: -100, currency: 'USD' })
  })

  it('excludes holds from pooled counts and checks distinct call dates separately per action', () => {
    const grade = gradeCall(call, closes(100, 110, 126), closes(200, 210, 126), now)[2]!
    const buys = Array.from({ length: 30 }, (_, i) => ({
      ...call, ...grade, callId: String(i), createdAt: new Date(+call.createdAt + (i % 9) * 86_400_000 + i * 1000),
    }))
    const holds = buys.map((row, i) => ({
      ...row, callId: `hold-${i}`, action: 'hold' as const, createdAt: new Date(+row.createdAt + i * 86_400_000),
    }))
    const summary = summarizeScorecard([...buys, ...holds])
    expect(summary).toMatchObject({ total: 30, right: 30, wrong: 0, flat: 0, ratePct: null })
    expect(summary.byAction.hold).toEqual({ total: 30, right: 30, wrong: 0, flat: 0, ratePct: 100 })
    const mixed = summarizeScorecard([...buys, ...holds, {
      ...call, ...grade, action: 'trim', outcome: 'flat', createdAt: new Date('2026-02-01'),
    }])
    expect(mixed.ratePct).toBeCloseTo(100 * 30 / 31)
    expect(mixed.byAction.buy?.ratePct).toBeNull()
  })

  it('reports only overdue calls without a verdict, including holds and superseded calls', async () => {
    const grade = gradeCall(call, closes(100, 110, 126), closes(200, 210, 126), now)[2]!
    const cutoff = +now - 190 * 86_400_000
    fake = createFakeDb(() => [
      { call, grade },
      { call: { ...call, id: 'old', supersededAt: now }, grade: null },
      { call: { ...call, id: 'hold', action: 'hold', createdAt: new Date(cutoff) }, grade: null },
      { call: { ...call, id: 'recent', createdAt: new Date(cutoff + 1) }, grade: null },
      { call: { ...call, id: 'skip', action: 'no_view' }, grade: null },
    ])
    expect(await getScorecard(now)).toMatchObject({ total: 1, right: 1, ungraded: 2 })
  })

  it('uses only adjusted daily closes and leaves a gap over five sessions ungraded', async () => {
    fake = createFakeDb(table => table === 'advice_calls' ? [call] : [])
    chart.mockImplementation(async (symbol: string) => ({
      quotes: (symbol === 'SPY' ? closes(200, 210, 63) : closes(100, 110, 63)).map(({ time, close }, i) => ({
        date: new Date(time), close: 5, adjclose: i >= 15 && i <= 20 ? null : close,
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

it('values a sized call from the price it was graded from, not the quote in the brief', () => {
  const traded = closes(120, 132, 126).map(bar => ({ ...bar, traded: bar.close }))
  const grade = gradeCall(call, traded, closes(200, 210, 126), now)[2]!
  expect(grade.entryPrice).toBe(120)
  expect(summarizeScorecard([{ ...call, ...grade }]).sizedCalls[0]?.value).toBeCloseTo(120)
  expect(summarizeScorecard([{ ...call, ...grade, entryPrice: null }]).sizedCalls).toEqual([])
})

it('records the entry price as it traded, before later splits and dividends', async () => {
  fake = createFakeDb(table => table === 'advice_calls' ? [call] : [])
  // Bought at $100 on 2 January, then a 2-for-1 split: Yahoo now reports that day as $50, or $49 after a dividend.
  chart.mockImplementation(async (symbol: string) => symbol === 'SPY'
    ? { quotes: closes(200, 210, 20).map(({ time, close }) => ({ date: new Date(time), close, adjclose: close })) }
    : {
        quotes: closes(49, 53.9, 20).map(({ time, close }, i) => ({ date: new Date(time), close: i ? 54 : 50, adjclose: close })),
        events: { splits: [{ date: new Date('2026-01-12T14:30Z'), numerator: 2, denominator: 1, splitRatio: '2:1' }] },
      })
  await gradeMaturedCalls(now)
  const [insert] = fake.inserts
  expect(insert?.values).toMatchObject({ horizon: 20, entryPrice: 100 })
  expect((insert?.values as { symbolReturnPct: number }).symbolReturnPct).toBeCloseTo(10)
})

it('does not grade Treasury bill funds against shares, or count them as ungraded', async () => {
  const fund = { ...call, symbol: 'US.SGOV', action: 'hold' as const }
  expect(gradeCall(fund, closes(100, 101, 126), closes(200, 240, 126), now)).toEqual([])
  fake = createFakeDb(table => table === 'advice_calls' ? [fund] : [])
  const read = vi.fn(async () => closes(100, 101))
  await gradeMaturedCalls(now, read)
  expect(read).not.toHaveBeenCalled()
  fake = createFakeDb(() => [{ call: fund, grade: null }])
  expect(await getScorecard(now)).toMatchObject({ ungraded: 0 })
})

it('does not grade a call replaced before the first close the owner could act on', async () => {
  const grade = (supersededAt: string) => gradeCall({ ...call, supersededAt: new Date(supersededAt) }, closes(100, 110), closes(200, 210), now)
  expect(grade('2026-01-02T20:59:30Z')).toEqual([])
  expect(grade('2026-01-02T21:00Z')).toHaveLength(1)
  // Made after Friday's close and replaced on Monday morning.
  const weekend = { ...call, createdAt: new Date('2026-01-02T22:00Z'), supersededAt: new Date('2026-01-05T14:00Z') }
  expect(gradeCall(weekend, closes(100, 110, 21), closes(200, 210, 21), now)).toEqual([])
  fake = createFakeDb(() => [
    { call: weekend, grade: null },
    { call: { ...weekend, supersededAt: new Date('2026-01-05T21:00Z') }, grade: null },
  ])
  expect(await getScorecard(now)).toMatchObject({ ungraded: 1 })
})

it('waits only for calls that will get a verdict', async () => {
  const recent = { ...call, createdAt: new Date(+now - 10 * 86_400_000) }
  fake = createFakeDb(() => [
    { call: recent, grade: null },
    { call: { ...recent, symbol: 'US.SGOV', createdAt: new Date(+now - 20 * 86_400_000) }, grade: null },
    { call: { ...recent, action: 'no_view' }, grade: null },
  ])
  expect(await getScorecard(now)).toMatchObject({ waiting: 1, ungraded: 0, nextVerdictAt: new Date(+now + 173 * 86_400_000).toISOString() })
})
