import { and, asc, eq, lte, ne } from 'drizzle-orm'
import { getDb } from '../../../db/client'
import { adviceCalls, adviceGrades } from '../../../db/schema'
import {
  CALL_HORIZONS, MIN_GRADED_FOR_RATE, type CallAction, type CallOutcome, type Market,
} from '../../../types/briefs'
import { utcToZonedLocal } from '../../../types/zoned-time'
import { isWeekday, marketForSymbol, SESSIONS } from './calendar'

export const BENCHMARKS: Record<Market, string> = {
  US: 'SPY', HK: '2800.HK', SG: 'ES3.SI', MY: '0820EA.KL', CN: '510300.SS', JP: '1306.T',
}

export function benchmarkForSymbol(symbol: string): string | null {
  const market = marketForSymbol(symbol)
  return market ? BENCHMARKS[market] : null
}

/** US Treasury bill and floating-rate Treasury funds. They are held as cash, so trailing shares proves nothing. */
export const CASH_FUNDS = ['BIL', 'BILS', 'CLTL', 'GBIL', 'SGOV', 'SHV', 'TBIL', 'TFLO', 'USFR', 'VBIL', 'XBIL'].map(t => `US.${t}`)

export interface DailyClose {
  time: string
  /** Adjusted for splits and dividends. */
  close: number | null
  /** The price on the day itself. */
  traded?: number | null
}

type Call = typeof adviceCalls.$inferSelect
type Grade = typeof adviceGrades.$inferSelect
type GradeInput = Pick<Call, 'id' | 'symbol' | 'action' | 'createdAt'> & Partial<Pick<Call, 'supersededAt'>>
type ScoredCall = Pick<Call, 'symbol' | 'action' | 'createdAt' | 'qty' | 'currency'> & Partial<Pick<Call, 'supersededAt'>>
type ScoreRow = Grade & ScoredCall
const FINAL = CALL_HORIZONS[CALL_HORIZONS.length - 1]!

const MAX_GAP_SESSIONS = 5
const MIN_CALL_DATES = 10

function outcome(action: CallAction, excess: number): CallOutcome {
  if (action === 'hold') return excess < -10 ? 'wrong' : excess >= -2 ? 'right' : 'flat'
  const edge = action === 'trim' || action === 'sell' ? -excess : excess
  return edge > 2 ? 'right' : edge < -2 ? 'wrong' : 'flat'
}

function validPrice(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** Whether the call still stood at the first of these closes after it was made. */
function reachedAClose({ createdAt, supersededAt }: Pick<GradeInput, 'createdAt' | 'supersededAt'>, market: Market, dates: string[]): boolean {
  if (!supersededAt) return true
  const { zone, close } = SESSIONS[market]
  const [start, end] = [utcToZonedLocal(createdAt, zone), utcToZonedLocal(supersededAt, zone)]
  const first = dates.find(date => `${date}T${close}` > start)
  return !first || `${first}T${close}` <= end
}

/** The same without price bars, so an exchange holiday counts as a session. */
function countable(call: ScoredCall): boolean {
  const market = marketForSymbol(call.symbol)
  if (call.action === 'no_view' || CASH_FUNDS.includes(call.symbol)) return false
  if (!market) return true
  const day = Date.parse(utcToZonedLocal(call.createdAt, SESSIONS[market].zone).slice(0, 10))
  const dates = Array.from({ length: 5 }, (_, i) => new Date(day + i * 86_400_000).toISOString().slice(0, 10)).filter(isWeekday)
  return reachedAClose(call, market, dates)
}

export function gradeCall(call: GradeInput, stock: DailyClose[], benchmark: DailyClose[], now: Date): Grade[] {
  const market = marketForSymbol(call.symbol)
  const { action } = call
  if (!market || action === 'no_view' || CASH_FUNDS.includes(call.symbol)) return []
  const { zone, close } = SESSIONS[market]
  const start = utcToZonedLocal(call.createdAt, zone)
  const local = utcToZonedLocal(now, zone)
  const prices = new Map(stock.map(b => [b.time, b.close]))
  const traded = new Map(stock.map(b => [b.time, b.traded ?? null]))
  const index = new Map(benchmark.map(b => [b.time, b.close]))
  // The first close after the call is the first price the owner could act on.
  const sessions = [...new Set([...prices.keys(), ...index.keys()])]
    .filter(date => `${date}T${close}` > start && `${date}T${close}` <= local).sort()
  if (!reachedAClose(call, market, sessions)) return []

  function latest(series: Map<string, number | null>, at: number) {
    for (let i = at; i >= 0 && i >= at - MAX_GAP_SESSIONS; i--) {
      const price = series.get(sessions[i]!)
      if (validPrice(price)) return price
    }
  }

  function pair(at: number) {
    const date = sessions[at]
    if (!date) return
    const price = latest(prices, at)
    const base = latest(index, at)
    if (price !== undefined && base !== undefined) return { at, date, price, base }
  }

  let entry
  for (let i = 0; i <= MAX_GAP_SESSIONS && !entry; i++) entry = pair(i)
  if (!entry) return []

  // Walks back from the same session as the return, so both start from one close.
  const entryPrice = latest(traded, entry.at) ?? null
  const grades: Grade[] = []
  for (const horizon of CALL_HORIZONS) {
    const end = pair(entry.at + horizon)
    if (!end) continue
    const gradedOn = end.date
    const symbolReturnPct = 100 * (end.price - entry.price) / entry.price
    const benchmarkReturnPct = 100 * (end.base - entry.base) / entry.base
    // Floating-point noise at exactly 2 or 10 pp must not flip a verdict.
    const excess = Number((symbolReturnPct - benchmarkReturnPct).toFixed(10))
    grades.push({ callId: call.id, horizon, gradedOn, symbolReturnPct, benchmarkReturnPct, outcome: outcome(action, excess), entryPrice })
  }
  return grades
}

function counts() {
  return { total: 0, right: 0, wrong: 0, flat: 0, ratePct: null as number | null }
}

export function summarizeScorecard(rows: ScoreRow[]) {
  const all = counts()
  const dates: Partial<Record<CallAction | 'all', Set<string>>> = {}
  const byAction: Partial<Record<CallAction, ReturnType<typeof counts>>> = {}
  const sizedCalls: { callId: string, symbol: string, action: CallAction, value: number, currency: string }[] = []
  for (const row of rows) {
    const { action, callId, symbol, qty, currency, entryPrice } = row
    if (row.horizon !== FINAL || action === 'no_view') continue
    const date = row.createdAt.toISOString().slice(0, 10)
    for (const key of [action, 'all'] as const) {
      if (key === 'all' && action === 'hold') continue
      const tally = key === 'all' ? all : (byAction[key] ??= counts())
      const days = dates[key] ??= new Set<string>()
      days.add(date)
      tally.total++
      tally[row.outcome]++
      if (tally.total >= MIN_GRADED_FOR_RATE && days.size >= MIN_CALL_DATES) {
        tally.ratePct = 100 * tally.right / tally.total
      }
    }
    if (qty && currency && validPrice(entryPrice)) {
      const sign = action === 'hold' ? 0 : action === 'sell' || action === 'trim' ? -1 : 1
      const value = sign * qty * entryPrice * row.symbolReturnPct / 100
      sizedCalls.push({ callId, symbol, action, currency, value })
    }
  }
  return { ...all, byAction, sizedCalls }
}

const DAY = 86_400_000
/** A call counts as ungraded once it is this old without a verdict. */
const UNGRADED_AFTER_DAYS = 190
/** 126 sessions in calendar days, at about 252 sessions a year. */
const VERDICT_DAYS = 183

function scorecardFromCalls(rows: { call: ScoredCall, grade: Grade | null }[], now: Date) {
  const cutoff = +now - UNGRADED_AFTER_DAYS * DAY
  const graded: ScoreRow[] = []
  let ungraded = 0
  const waiting: number[] = []
  for (const { call, grade } of rows) {
    if (call.action === 'no_view') continue
    if (grade) graded.push({ ...call, ...grade })
    else if (!countable(call)) continue
    else if (+call.createdAt <= cutoff) ungraded++
    else waiting.push(+call.createdAt)
  }
  return {
    ...summarizeScorecard(graded),
    ungraded,
    /** Calls still inside their 126 sessions. */
    waiting: waiting.length,
    nextVerdictAt: waiting.length ? new Date(Math.min(...waiting) + VERDICT_DAYS * DAY).toISOString() : null,
  }
}

export async function getScorecard(now = new Date()) {
  const { symbol, action, createdAt, supersededAt, qty, currency } = adviceCalls
  const rows = await getDb().select({ call: { symbol, action, createdAt, supersededAt, qty, currency }, grade: adviceGrades }).from(adviceCalls)
    .leftJoin(adviceGrades, and(eq(adviceCalls.id, adviceGrades.callId), eq(adviceGrades.horizon, FINAL)))
  return scorecardFromCalls(rows, now)
}

async function adjustedCloses(symbol: string, period1: Date): Promise<DailyClose[]> {
  // getDailyBars drops adjclose. Keep the same Yahoo daily chart and never substitute raw closes.
  const { yahooClient, toYahooSymbol } = await import('../yahoo')
  const chart = await yahooClient.chart(toYahooSymbol(symbol), { period1, interval: '1d' })
  // Yahoo restates old closes after a split. Undo that, because a call's share count is from before it.
  const splits = (chart.events?.splits ?? []).map(s => ({ day: s.date.toISOString().slice(0, 10), ratio: s.numerator / s.denominator }))
  return chart.quotes.map(q => {
    const time = q.date.toISOString().slice(0, 10)
    const ratio = splits.reduce((product, s) => s.day > time ? product * s.ratio : product, 1)
    return { time, close: q.adjclose ?? null, traded: q.close === null ? null : q.close * ratio }
  })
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
    if (!benchmark || CASH_FUNDS.includes(call.symbol) || (call.benchmarkSymbol && call.benchmarkSymbol !== benchmark)) continue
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
