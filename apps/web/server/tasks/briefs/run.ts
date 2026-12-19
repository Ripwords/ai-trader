import { desc } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../../../db/client'
import { investmentSnapshots } from '../../../db/schema'
import type { BriefSettings, Market } from '../../../types/briefs'
import { marketForSymbol } from '../../lib/briefs/calendar'
import { getBriefSettings } from '../../lib/briefs/settings'
import { planSlots } from '../../lib/briefs/slots'
import {
  claimBrief, failBrief, finishBrief, LEASE_MS, planBriefs, renewBriefLease, skipBrief, type BriefRunner, type ClaimedBrief,
} from '../../lib/briefs/store'
import { withDeadline } from '../../lib/investment-history'
import { getInvestmentPortfolio } from '../../lib/investment-portfolio'
import { getNotificationSettings } from '../../lib/notification-settings'
import { createScheduledJob } from '../../lib/scheduler'

const positions = z.array(z.object({ symbol: z.string(), qty: z.number() }))
let live: { expires: number, markets: Promise<Market[]> } | undefined

function marketsFor(rows: z.infer<typeof positions>) {
  return rows.filter(p => p.qty !== 0).map(p => marketForSymbol(p.symbol)).filter(m => m !== null)
}

async function liveMarkets() {
  const portfolio = await withDeadline(getInvestmentPortfolio(), 30_000, 'brief holdings')
  if (portfolio.status === 'unavailable') throw new Error('brief holdings unavailable')
  return marketsFor(portfolio.positions)
}

async function heldMarkets() {
  const [latest] = await getDb().select({
    capturedAt: investmentSnapshots.capturedAt, positions: investmentSnapshots.positions,
  }).from(investmentSnapshots).orderBy(desc(investmentSnapshots.capturedAt)).limit(1)
  const now = Date.now()
  if (latest && now - +latest.capturedAt < 36 * 3_600_000) return marketsFor(positions.parse(latest.positions))
  // Share failures too, so an outage doesn't trigger a quote per holding every minute.
  if (!live || now >= live.expires) live = { expires: now + 30 * 60_000, markets: liveMarkets() }
  return live.markets
}

export async function runBriefTick(runBrief: BriefRunner) {
  const settings = await getBriefSettings()
  if (!settings.enabled) return
  const { timezone } = await getNotificationSettings()
  // Missing holdings must not block the morning brief or work already queued.
  let holdingsError: unknown
  const markets = settings.markets ?? await heldMarkets().catch((err: unknown) => {
    holdingsError = err
    return []
  })
  const now = new Date()
  await planBriefs(planSlots(now, timezone, settings, markets), now)
  const brief = await claimBrief()
  if (brief) await runClaim(brief, settings, timezone, runBrief)
  if (holdingsError) throw holdingsError
}

async function runClaim(brief: ClaimedBrief, settings: BriefSettings, timezone: string, runBrief: BriefRunner) {
  const controller = new AbortController()
  const { signal } = controller
  const lostLease = new Error('brief lease lost')
  const deadline = setTimeout(() => controller.abort(new Error('brief runner timed out after 15 minutes')), 15 * 60_000)
  const expire = () => controller.abort(lostLease)
  let expiry = setTimeout(expire, (brief.leaseUntil?.getTime() ?? 0) - Date.now())
  let settled = false
  const renewal = setInterval(async () => {
    const now = new Date()
    try {
      const renewed = await renewBriefLease(brief, now)
      if (settled || signal.aborted) return
      if (!renewed) return expire()
      clearTimeout(expiry)
      expiry = setTimeout(expire, +now + LEASE_MS - Date.now())
    }
    catch (err) {
      console.warn('[briefs:run] lease renewal failed', err)
    }
  }, LEASE_MS / 3)
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const running = Promise.resolve().then(() => runBrief(brief, {
    settings, timezone, signal,
    finish: async (result, publish) => !signal.aborted && finishBrief(brief, result, publish),
    skip: async reason => !signal.aborted && skipBrief(brief, reason),
  }))
  try {
    await Promise.race([running, aborted])
  }
  catch (err) {
    if (signal.aborted) await withDeadline(running, 30_000, 'brief cleanup').catch(() => {})
    if (err !== lostLease) await failBrief(brief, err instanceof Error ? err.message : String(err))
    throw err
  }
  finally {
    settled = true
    clearTimeout(expiry)
    clearInterval(renewal)
    clearTimeout(deadline)
  }
}

const job = createScheduledJob('briefs:run', () => runBriefTick(async (brief, deps) => {
  const { runBrief } = await import('../../lib/briefs/run')
  await runBrief(brief, deps)
}), { timeoutMs: 17 * 60_000 })

export default defineTask({
  meta: { name: 'briefs:run', description: 'Plan due briefs and run the oldest available slot' },
  async run() {
    await job()
    return { result: 'ok' }
  },
})
