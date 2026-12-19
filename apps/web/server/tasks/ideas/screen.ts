import { eq, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../../../db/client'
import { appSettings, ideaCandidates } from '../../../db/schema'
import { liveSources } from '../../lib/briefs/gather'
import { portfolioExclusions, rateLimited, SCREEN_KEY, screenIdeas, type RankedCandidate, type ScreenSources } from '../../lib/briefs/ideas'
import { getBriefSettings } from '../../lib/briefs/settings'
import { createScheduledJob } from '../../lib/scheduler'
import { untilAborted } from '../../lib/within'
import { getScreenDetails, getScreenPage } from '../../lib/yahoo'

const LIMIT_MS = 8 * 60_000
const DAY_MS = 86_400_000

const screenState = z.object({
  at: z.string().datetime().optional(), count: z.number().int().optional(),
  night: z.string().optional(), attempts: z.number().int().nonnegative().optional(),
})

export function nextAttempt(value: unknown, now: Date) {
  const last = screenState.parse(value)
  const due = new Date(now)
  due.setUTCHours(21, 25, 0, 0)
  if (due > now) due.setUTCDate(due.getUTCDate() - 1)
  if (last.at && Date.parse(last.at) >= +due) return null
  const night = due.toISOString()
  const attempts = last.night === night ? last.attempts ?? 0 : 0
  return attempts >= 3 ? null : { ...last, night, attempts: attempts + 1 }
}

async function claimAttempt(now: Date) {
  return getDb().transaction(async (tx) => {
    await tx.insert(appSettings).values({ key: SCREEN_KEY, value: {} }).onConflictDoNothing()
    const [last] = await tx.select().from(appSettings).where(eq(appSettings.key, SCREEN_KEY)).for('update')
    const value = nextAttempt(last!.value, now)
    if (value) await tx.update(appSettings).set({ value, updatedAt: now }).where(eq(appSettings.key, SCREEN_KEY))
    return value !== null
  })
}

async function save(candidates: RankedCandidate[], now: Date) {
  const screenedOn = now.toISOString().slice(0, 10)
  const oldest = new Date(+now - 4 * DAY_MS).toISOString().slice(0, 10)
  await getDb().transaction(async (tx) => {
    await tx.delete(ideaCandidates).where(or(eq(ideaCandidates.screenedOn, screenedOn), lt(ideaCandidates.screenedOn, oldest)))
    if (candidates.length) await tx.insert(ideaCandidates).values(candidates.map(c => ({ ...c, screenedOn })))
    // A successful empty day has no candidate row. Keep its date even if tomorrow's job fails.
    const value = { at: now.toISOString(), count: candidates.length }
    await tx.insert(appSettings).values({ key: SCREEN_KEY, value })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value: sql`${appSettings.value} || excluded.value`, updatedAt: now },
      })
  })
}

export async function runScreen(sources: ScreenSources & { save: typeof save }, now: Date, excluded: string[]) {
  let next = 0
  let throttled = false
  const signal = AbortSignal.timeout(Math.max(0, LIMIT_MS - (Date.now() - +now)))
  const paced = async <T>(request: () => Promise<T>): Promise<T> => {
    while (true) {
      if (next > Date.now()) await new Promise(resolve => setTimeout(resolve, next - Date.now()))
      signal.throwIfAborted()
      next = Date.now() + 1000
      try {
        return await untilAborted(request(), signal)
      }
      catch (err) {
        if (throttled || !rateLimited(err)) throw err
        throttled = true
        next = Date.now() + 5000
      }
    }
  }
  const candidates = await screenIdeas({
    page: (id, start) => paced(() => sources.page(id, start)),
    details: symbol => paced(() => sources.details(symbol)),
  }, now, excluded, signal)
  signal.throwIfAborted()
  await sources.save(candidates, now)
}

const job = createScheduledJob('ideas:screen', async () => {
  const now = new Date()
  const settings = await getBriefSettings()
  if (!settings.enabled || !settings.kinds.morning) return
  if (!await claimAttempt(now)) return
  const sources = liveSources()
  const [investments, netWorth, recent, plan] = await Promise.all([
    sources.investments(), sources.netWorth(), sources.ideaExclusions(now), sources.planSettings(),
  ])
  const held = portfolioExclusions(investments, netWorth)
  if (!held) throw new Error('Incomplete holdings for the ideas screen')
  await runScreen({ page: getScreenPage, details: getScreenDetails, save }, now, [...held, ...recent, ...plan.locked_symbols])
}, { timeoutMs: LIMIT_MS + 10_000 })

export default defineTask({
  meta: { name: 'ideas:screen', description: 'Screen US stocks outside the portfolio after the close' },
  async run() {
    await job()
    return { result: 'ok' }
  },
})
