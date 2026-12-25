import { and, eq, like, notInArray, sql } from 'drizzle-orm'
import { ofetch } from 'ofetch'
import { getDb } from '../../../db/client'
import { appSettings } from '../../../db/schema'
import { MARKETS, type BriefSettings, type Market } from '../../../types/briefs'
import { utcToZonedLocal } from '../../../types/zoned-time'
import { getInvestmentPortfolio, type InvestmentPortfolio, type InvestmentPosition } from '../investment-portfolio'
import { resolveCik, secUserAgent, type Submissions } from '../sec-edgar'
import { getDailyBars } from '../yahoo'
import { isInSession, marketForSymbol, SESSIONS } from './calendar'
import { insertEvent, type EventSlot } from './store'

type Position = Pick<InvestmentPosition, 'symbol' | 'qty' | 'day_change_pct' | 'day_change_value' | 'market_value' | 'weight_pct' | 'quote_time'>
type Portfolio = Pick<InvestmentPortfolio, 'unread_accounts' | 'total_day_change_pct' | 'total_market_value_reporting' | 'day_change_missing_symbols'>
  & { positions: Position[] }
type Trigger = Record<string, unknown> & { reason: string } & (
  | { type: 'move' | 'filing', symbol: string }
  | { type: 'drawdown', symbol: null, session: Market }
)
type Recent = Submissions['filings']['recent']

export function dailyVolatility(prices: number[]): number | null {
  const closes = prices.slice(-61)
  if (closes.length < 61 || closes.some(p => !Number.isFinite(p) || p <= 0)) return null
  const returns = closes.slice(1).map((p, i) => 100 * (p / closes[i]! - 1))
  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length
  return Math.sqrt(returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (returns.length - 1))
}

export function freshQuote(quoteTime: string | null | undefined, market: Market, now: Date) {
  if (!quoteTime || !/(Z|[+-]\d\d:\d\d)$/.test(quoteTime)) return false
  const time = new Date(quoteTime)
  const age = +now - +time
  // Free quotes lag by 15 minutes. Allow one polling interval on top.
  return age >= 0 && age <= 20 * 60_000 && isInSession(market, time)
}

export function priceEvents(portfolio: Portfolio, vol: Map<string, number | null>, now: Date) {
  const events: Trigger[] = []
  const reasons: string[] = []
  const total = portfolio.total_market_value_reporting
  if (!total || total <= 0 || !Number.isFinite(total)) return { events, reasons: ['missing FX or investments total'] }
  if (portfolio.unread_accounts.length) return { events, reasons: ['incomplete investments total'] }

  let session: Market | undefined
  let impact = 0
  let complete = !portfolio.day_change_missing_symbols.length
  for (const p of portfolio.positions) {
    const { symbol, day_change_pct: movePct, weight_pct: weight, day_change_value: change } = p
    const market = marketForSymbol(symbol)
    if (!p.qty || !market || !isInSession(market, now)) continue
    if (!freshQuote(p.quote_time, market, now)) {
      reasons.push(`${symbol}: stale or unknown quote time`)
      complete = false
      continue
    }
    if (weight == null || !Number.isFinite(weight) || !Number.isFinite(p.market_value) || p.market_value <= 0) {
      reasons.push(`${symbol}: missing FX or market value`)
      complete = false
      continue
    }
    if (movePct == null || change == null || !Number.isFinite(movePct) || !Number.isFinite(change)) {
      reasons.push(`${symbol}: missing daily change`)
      complete = false
      continue
    }
    const impactPct = Number((weight * change / p.market_value).toFixed(10))
    impact += impactPct
    if (impactPct < 0) session = market
    const volatilityPct = vol.get(symbol)
    if (volatilityPct == null || !Number.isFinite(volatilityPct) || volatilityPct < 0) {
      reasons.push(`${symbol}: missing 60-day volatility`)
    } else if (Math.abs(movePct) >= 2 * volatilityPct && Math.abs(impactPct) >= 0.25) {
      const multiple = volatilityPct > 0 ? `, ${(Math.abs(movePct) / volatilityPct).toFixed(1)} times its usual daily move` : ''
      const amount = Number(Math.abs(impactPct).toFixed(2))
      const effect = impactPct < 0 ? `taking ${amount}% off` : `adding ${amount}% to`
      const reason = `${symbol.slice(symbol.indexOf('.') + 1)} is ${movePct < 0 ? 'down' : 'up'} ${Math.abs(movePct).toFixed(1)}% today${multiple}, ${effect} the investments.`
      events.push({ type: 'move', symbol, reason, movePct, volatilityPct, impactPct, quoteTime: p.quote_time })
    }
  }

  const changePct = portfolio.total_day_change_pct
  // Closed markets may contribute to the total but must never cause the alert.
  if (session && complete && changePct != null && Number.isFinite(changePct) && changePct <= -1.5
    && Number((impact * (1 + changePct / 100)).toFixed(10)) <= -1.5) {
    const reason = `Your investments are down ${Math.abs(changePct).toFixed(1)}% today.`
    events.push({ type: 'drawdown', symbol: null, session, reason, changePct, total })
  }
  return { events, reasons }
}

const ACCESSIONS = 100
const forms = new Set(['8-K', '10-Q', '10-K', '6-K'])

export function newFilings(recent: Recent, previous: string[] | null) {
  if (previous === null) return []
  const seen = new Set(previous)
  return recent.form.slice(0, ACCESSIONS).flatMap((form, i) => {
    const accession = recent.accessionNumber[i]
    const filingDate = recent.filingDate[i]
    return forms.has(form) && accession && filingDate && !seen.has(accession)
      ? [{ form, accession, filingDate }] : []
  })
}

export async function claimFilingCheck(now: Date) {
  const value = { at: +now }
  const rows = await getDb().insert(appSettings).values({ key: 'brief:filings', value })
    .onConflictDoUpdate({
      target: appSettings.key, set: { value, updatedAt: now },
      setWhere: sql`(${appSettings.value}->>'at')::bigint <= ${+now - 30 * 60_000}`,
    }).returning({ key: appSettings.key })
  return rows.length > 0
}

const BASELINE = 'brief:filings:'

/** US holdings at the last complete read: `checkFilings` keeps a baseline for exactly those that file with the SEC. */
async function knownFilers() {
  const rows = await getDb().select({ key: appSettings.key }).from(appSettings).where(like(appSettings.key, `${BASELINE}%`))
  return rows.map(r => r.key.slice(BASELINE.length))
}

async function checkFilings(symbols: string[], emit: (event: Trigger) => Promise<void>, complete: boolean) {
  // Only a complete read shows that a holding is gone.
  if (complete) {
    await getDb().delete(appSettings).where(and(
      like(appSettings.key, `${BASELINE}%`),
      symbols.length ? notInArray(appSettings.key, symbols.map(s => BASELINE + s)) : undefined,
    ))
  }
  for (const symbol of symbols) {
    try {
      const match = await resolveCik(symbol)
      if (!match) {
        console.warn('[briefs:events] no SEC issuer for', symbol)
        continue
      }
      const key = BASELINE + symbol
      const [row] = await getDb().select().from(appSettings).where(eq(appSettings.key, key))
      const previous = Array.isArray(row?.value) ? row.value.filter((v): v is string => typeof v === 'string') : null
      // Keep submissions sequential and leave headroom for other EDGAR reads.
      await new Promise(resolve => setTimeout(resolve, 250))
      const sub = await ofetch<Submissions>(`https://data.sec.gov/submissions/CIK${match.cik}.json`, {
        headers: { 'User-Agent': secUserAgent(), Accept: 'application/json' }, retry: 0, timeout: 20_000,
      })
      const recent = sub.filings.recent
      const filings = newFilings(recent, previous)
      if (filings.length) {
        const reason = `${symbol.slice(3)} filed ${filings.map(f => f.form).join(', ')} with the SEC.`
        await emit({ type: 'filing', symbol, reason, cik: match.cik, filings })
      }
      const value = recent.accessionNumber.slice(0, ACCESSIONS)
      await getDb().insert(appSettings).values({ key, value })
        .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } })
    } catch (err) {
      console.warn('[briefs:events] filing check failed', symbol, err)
    }
  }
}

const volatility = defineCachedFunction(async (symbol: string, date: string) => {
  const bars = await getDailyBars(symbol, 62)
  return dailyVolatility(bars.filter(bar => bar.time < date).map(bar => bar.close))
}, {
  name: 'brief-volatility', maxAge: 86_400, swr: false, getKey: (symbol, date) => `${symbol}:${date}`,
  validate: entry => entry.value != null,
})

interface EventDeps {
  portfolio(): Promise<Portfolio>
  claim?(now: Date): Promise<boolean>
  volatility(symbol: string, date: string): Promise<number | null>
  /** US symbols known to be held, for when the broker cannot be read in full. */
  known?(): Promise<string[]>
  filings(symbols: string[], emit: (event: Trigger) => Promise<void>, complete: boolean): Promise<void>
  insert(slot: EventSlot): ReturnType<typeof insertEvent>
}

const investments = defineCachedFunction(getInvestmentPortfolio, { name: 'brief-investments', maxAge: 60, swr: false })
let heldMarkets: readonly Market[] = MARKETS

const live: EventDeps = {
  async portfolio() {
    const portfolio = await investments()
    if (portfolio.status === 'unavailable') throw new Error('investments unavailable')
    if (!portfolio.unread_accounts.length) {
      heldMarkets = [...new Set(portfolio.positions.map(p => marketForSymbol(p.symbol)).filter(m => m !== null))]
    }
    return portfolio
  },
  volatility,
  claim: claimFilingCheck,
  known: knownFilers,
  filings: checkFilings,
  insert: insertEvent,
}

export async function checkEvents(settings: BriefSettings, clock: () => Date, deps: EventDeps = live) {
  if (!settings.enabled || !settings.kinds.event) return
  async function emit(trigger: Trigger) {
    const { symbol, type } = trigger
    const market = symbol ? marketForSymbol(symbol) : null
    const session = trigger.type === 'drawdown' ? trigger.session : market
    if (!session) return
    const localDate = utcToZonedLocal(now, SESSIONS[session].zone).slice(0, 10)
    const slotKey = `event:${symbol ?? 'PORTFOLIO'}:${type}:${localDate}`
    const result = await deps.insert({ slotKey, kind: 'event', market, localDate, dueAt: now, trigger })
    if (result === 'dropped') console.warn('[briefs:events] daily cap reached, dropped', slotKey)
  }

  let now = clock()
  async function checkKnownFilings(read: string[]) {
    const symbols = [...new Set([...read, ...await deps.known?.() ?? []])]
    if (symbols.length && (!deps.claim || await deps.claim(now))) await deps.filings(symbols, emit, false)
  }

  let portfolio: Portfolio
  try {
    portfolio = await deps.portfolio()
  } catch (err) {
    now = clock()
    await checkKnownFilings([]).catch((err: unknown) => console.warn('[briefs:events] filing check failed', err))
    throw err
  }
  now = clock()
  const us: string[] = []
  const vol = new Map<string, number | null>()
  for (const p of portfolio.positions) {
    const market = marketForSymbol(p.symbol)
    if (!market || !p.qty) continue
    if (market === 'US') us.push(p.symbol)
    if (!isInSession(market, now) || !freshQuote(p.quote_time, market, now)) continue
    const date = utcToZonedLocal(now, SESSIONS[market].zone).slice(0, 10)
    vol.set(p.symbol, await deps.volatility(p.symbol, date).catch(() => null))
  }
  if (portfolio.positions.length) {
    now = clock()
    const { events, reasons } = priceEvents(portfolio, vol, now)
    for (const reason of reasons) console.warn('[briefs:events]', reason)
    for (const trigger of events) await emit(trigger)
  }
  if (portfolio.unread_accounts.length) await checkKnownFilings(us)
  else if (!deps.claim || await deps.claim(now)) await deps.filings(us, emit, true)
}

export async function runEventChecks(settings: BriefSettings, now: Date) {
  if (!settings.enabled || !settings.kinds.event) return
  if (!heldMarkets.some(market => isInSession(market, now))) {
    const [recent] = await getDb().select({ key: appSettings.key }).from(appSettings).where(and(
      eq(appSettings.key, 'brief:filings'), sql`(${appSettings.value}->>'at')::bigint > ${+now - 30 * 60_000}`,
    ))
    if (recent) return
  }
  await checkEvents(settings, () => new Date())
}
