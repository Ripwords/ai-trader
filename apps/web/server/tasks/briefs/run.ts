import { desc } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../../../db/client'
import { investmentSnapshots } from '../../../db/schema'
import type { BriefSettings } from '../../../types/briefs'
import { marketForSymbol } from '../../lib/briefs/calendar'
import { checkBriefs } from '../../lib/briefs/checks'
import { getBriefSettings } from '../../lib/briefs/settings'
import { planSlots } from '../../lib/briefs/slots'
import {
  claimBrief, failBrief, LEASE_MS, planBriefs, renewBriefLease, skipBrief, stageBrief, type BriefRunner, type ClaimedBrief,
} from '../../lib/briefs/store'
import { withDeadline } from '../../lib/investment-history'
import { getInvestmentPortfolio } from '../../lib/investment-portfolio'
import { getNotificationSettings } from '../../lib/notification-settings'
import { createScheduledJob } from '../../lib/scheduler'

const positions = z.array(z.object({ symbol: z.string(), qty: z.number() }))
let live: { expires: number, markets: ReturnType<typeof liveMarkets> } | undefined

function marketsFor(rows: z.infer<typeof positions>) {
  return rows.filter(p => p.qty !== 0).map(p => marketForSymbol(p.symbol)).filter(m => m !== null)
}

async function liveMarkets() {
  const portfolio = await withDeadline(getInvestmentPortfolio(), 30_000, 'brief holdings')
  if (portfolio.status === 'unavailable') throw new Error('brief holdings unavailable')
  return { markets: marketsFor(portfolio.positions), partial: portfolio.unread_accounts.length > 0 }
}

async function snapshotMarkets() {
  const [latest] = await getDb().select({ positions: investmentSnapshots.positions })
    .from(investmentSnapshots).orderBy(desc(investmentSnapshots.capturedAt)).limit(1)
  return latest && marketsFor(positions.parse(latest.positions))
}

async function heldMarkets() {
  const now = Date.now()
  // Share failures too, so an outage doesn't trigger a quote per holding every minute.
  if (!live || now >= live.expires) live = { expires: now + 30 * 60_000, markets: liveMarkets() }
  let current
  try {
    current = await live.markets
  }
  catch (err) {
    const fallback = await snapshotMarkets()
    if (!fallback) throw err
    return fallback
  }
  if (!current.partial) return current.markets
  const fallback = await snapshotMarkets().catch((err: unknown) => {
    console.warn('[briefs:run] snapshot unavailable for unread accounts', err)
    return []
  })
  return [...current.markets, ...(fallback ?? [])]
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
  let completion: Promise<boolean> | undefined
  let settled = false
  const renewal = setInterval(async () => {
    const now = new Date()
    try {
      const renewed = await renewBriefLease(brief, now)
      if (settled || signal.aborted) return
      if (!renewed) {
        // A renewal can observe the committed finish or skip before its promise resolves.
        if (!completion || !await completion) expire()
        return
      }
      clearTimeout(expiry)
      expiry = setTimeout(expire, +now + LEASE_MS - Date.now())
    }
    catch (err) {
      console.warn('[briefs:run] lease renewal failed', err)
    }
  }, LEASE_MS / 3)
  function stopRenewing() {
    settled = true
    clearTimeout(expiry)
    clearInterval(renewal)
  }
  async function complete(write: () => Promise<boolean>) {
    if (signal.aborted) return false
    completion = write()
    const committed = await completion
    if (committed) stopRenewing()
    return committed
  }
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const running = Promise.resolve().then(() => runBrief(brief, {
    settings, timezone, signal,
    finish: draft => complete(() => stageBrief(brief, draft)),
    skip: reason => complete(() => skipBrief(brief, reason)),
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
    stopRenewing()
    clearTimeout(deadline)
  }
}

const check = createScheduledJob('briefs:check', async () => {
  const { timezone } = await getNotificationSettings()
  await checkBriefs(timezone)
}, { timeoutMs: 55_000 })

const job = createScheduledJob('briefs:run', () => runBriefTick(async (brief, deps) => {
  const { runBrief } = await import('../../lib/briefs/run')
  await runBrief(brief, deps)
  void check()
}), { timeoutMs: 17 * 60_000 })

export default defineTask({
  meta: { name: 'briefs:run', description: 'Plan due briefs and run the oldest available slot' },
  async run() {
    // Nitro won't tick again until this task returns. The guarded writer can take 15 minutes.
    void job()
    await check()
    return { result: 'ok' }
  },
})
