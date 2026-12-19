import { and, asc, eq, lte, ne } from 'drizzle-orm'
import { getDb } from '../../../db/client'
import { adviceCalls, adviceGrades } from '../../../db/schema'
import {
  CALL_HORIZONS, MIN_GRADED_FOR_RATE, type CallAction, type CallOutcome, type Market,
} from '../../../types/briefs'
import { utcToZonedLocal } from '../../../types/zoned-time'
import { marketForSymbol, SESSIONS } from './calendar'

export const BENCHMARKS: Record<Market, string> = {
  US: 'SPY', HK: '2800.HK', SG: 'ES3.SI', MY: '0820EA.KL', CN: '510300.SS', JP: '1306.T',
}

export function benchmarkForSymbol(symbol: string): string | null {
  const market = marketForSymbol(symbol)
  return market ? BENCHMARKS[market] : null
}

export interface DailyClose {
  time: string
  close: number | null
}

type Call = typeof adviceCalls.$inferSelect
type Grade = typeof adviceGrades.$inferSelect
type GradeInput = Pick<Call, 'id' | 'symbol' | 'action' | 'createdAt'>
type ScoreRow = Grade & Pick<Call, 'symbol' | 'action' | 'priceAtCall' | 'qty' | 'currency'>
const FINAL = CALL_HORIZONS[CALL_HORIZONS.length - 1]!

function outcome(action: CallAction, excess: number): CallOutcome {
  if (action === 'hold') return excess < -10 ? 'wrong' : excess >= -2 ? 'right' : 'flat'
  const edge = action === 'trim' || action === 'sell' ? -excess : excess
  return edge > 2 ? 'right' : edge < -2 ? 'wrong' : 'flat'
}

function validPrice(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

export function gradeCall(call: GradeInput, stock: DailyClose[], benchmark: DailyClose[], now: Date): Grade[] {
  const market = marketForSymbol(call.symbol)
  const { action } = call
  if (!market || action === 'no_view') return []
  const { zone, close } = SESSIONS[market]
  const start = utcToZonedLocal(call.createdAt, zone)
  const local = utcToZonedLocal(now, zone)
  const prices = new Map(stock.map(b => [b.time, b.close]))
  const index = new Map(benchmark.map(b => [b.time, b.close]))
  // Counting only paired closes would silently slide the horizon past a missing price.
  const sessions = [...new Set([...prices.keys(), ...index.keys()])]
    .filter(date => `${date}T${close}` > start && `${date}T${close}` <= local).sort()
  const entry = sessions[0]
  if (!entry) return []
  const stockEntry = prices.get(entry)
  const benchmarkEntry = index.get(entry)
  if (!validPrice(stockEntry) || !validPrice(benchmarkEntry)) return []

  const grades: Grade[] = []
  for (const horizon of CALL_HORIZONS) {
    const gradedOn = sessions[horizon]
    if (!gradedOn) continue
    const price = prices.get(gradedOn)
    const base = index.get(gradedOn)
    if (!validPrice(price) || !validPrice(base)) continue
    const symbolReturnPct = 100 * (price - stockEntry) / stockEntry
    const benchmarkReturnPct = 100 * (base - benchmarkEntry) / benchmarkEntry
    // Floating-point noise at exactly 2 or 10 pp must not flip a verdict.
    const excess = Number((symbolReturnPct - benchmarkReturnPct).toFixed(10))
    grades.push({ callId: call.id, horizon, gradedOn, symbolReturnPct, benchmarkReturnPct, outcome: outcome(action, excess) })
  }
  return grades
}

function counts() {
  return { total: 0, right: 0, wrong: 0, flat: 0, ratePct: null as number | null }
}

export function summarizeScorecard(rows: ScoreRow[]) {
  const all = counts()
  const byAction: Partial<Record<CallAction, ReturnType<typeof counts>>> = {}
  const sizedCalls: { callId: string, symbol: string, action: CallAction, value: number, currency: string }[] = []
  for (const row of rows) {
    const { action, callId, symbol, qty, currency, priceAtCall } = row
    if (row.horizon !== FINAL || action === 'no_view') continue
    const group = byAction[action] ??= counts()
    for (const tally of [all, group]) {
      tally.total++
      tally[row.outcome]++
      if (tally.total >= MIN_GRADED_FOR_RATE) tally.ratePct = 100 * tally.right / tally.total
    }
    if (qty && currency && validPrice(priceAtCall)) {
      const sign = action === 'hold' ? 0 : action === 'sell' || action === 'trim' ? -1 : 1
      const value = sign * qty * priceAtCall * row.symbolReturnPct / 100
      sizedCalls.push({ callId, symbol, action, currency, value })
    }
  }
  return { ...all, byAction, sizedCalls }
}

export async function getScorecard() {
  const rows = await getDb().select({ grade: adviceGrades, call: adviceCalls }).from(adviceGrades)
    .innerJoin(adviceCalls, eq(adviceCalls.id, adviceGrades.callId)).where(eq(adviceGrades.horizon, FINAL))
  return summarizeScorecard(rows.map(({ call, grade }) => ({ ...call, ...grade })))
}

async function adjustedCloses(symbol: string, period1: Date): Promise<DailyClose[]> {
  // getDailyBars drops adjclose. Keep the same Yahoo daily chart and never substitute raw closes.
  const { yahooClient, toYahooSymbol } = await import('../yahoo')
  const chart = await yahooClient.chart(toYahooSymbol(symbol), { period1, interval: '1d' })
  return chart.quotes.map(q => ({ time: q.date.toISOString().slice(0, 10), close: q.adjclose ?? null }))
}

export async function gradeMaturedCalls(now = new Date(), read = adjustedCloses): Promise<number> {
  const db = getDb()
  const calls = await db.select().from(adviceCalls).where(and(
    ne(adviceCalls.action, 'no_view'),
    lte(adviceCalls.createdAt, new Date(+now - (CALL_HORIZONS[0] - 1) * 86_400_000)),
  )).orderBy(asc(adviceCalls.createdAt))
  if (!calls.length) return 0
  const existing = await db.select({ callId: adviceGrades.callId, horizon: adviceGrades.horizon }).from(adviceGrades)
  const done = new Set(existing.map(g => `${g.callId}:${g.horizon}`))
  const cache = new Map<string, Promise<DailyClose[]>>()
  const failures: unknown[] = []
  function closes(symbol: string, from: Date) {
    // Oldest calls first, so each series covers all later calls on the same listing.
    if (!cache.has(symbol)) cache.set(symbol, read(symbol, from).catch((err: unknown) => {
      failures.push(err)
      return []
    }))
    return cache.get(symbol)!
  }
  let added = 0
  for (const call of calls) {
    const benchmark = benchmarkForSymbol(call.symbol)
    if (!benchmark || (call.benchmarkSymbol && call.benchmarkSymbol !== benchmark)) continue
    if (CALL_HORIZONS.every(h => done.has(`${call.id}:${h}`))) continue
    // Yahoo timestamps daily bars at the open, even for calls made later in that session.
    const from = new Date(+call.createdAt - 86_400_000)
    const [stock, index] = await Promise.all([closes(call.symbol, from), closes(benchmark, from)])
    for (const grade of gradeCall(call, stock, index, now)) {
      if (done.has(`${call.id}:${grade.horizon}`)) continue
      const rows = await db.insert(adviceGrades).values(grade).onConflictDoNothing().returning({ id: adviceGrades.callId })
      added += rows.length
    }
  }
  if (failures.length) throw new AggregateError(failures, `${failures.length} daily price series unavailable`)
  return added
}
