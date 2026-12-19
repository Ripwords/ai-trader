import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../../../db/client'
import { appSettings } from '../../../db/schema'
import { BRIEF_KINDS, briefSettingsSchema, DEFAULT_BRIEF_SETTINGS, type BriefSettings } from '../../../types/briefs'

export const BRIEF_SETTINGS_KEY = 'briefs'

const storedSettings = briefSettingsSchema.extend({ kinds: briefSettingsSchema.shape.kinds.partial() }).partial()
const record = z.record(z.unknown()).catch({})

function recoverSettings(value: unknown): BriefSettings {
  const stored = record.parse(value)
  const savedKinds = record.parse(stored.kinds)
  const kinds = { ...DEFAULT_BRIEF_SETTINGS.kinds }
  for (const kind of BRIEF_KINDS) {
    const flag = savedKinds[kind]
    if (typeof flag === 'boolean') kinds[kind] = flag
  }
  const { morningTime, markets } = briefSettingsSchema.shape
  return {
    enabled: stored.enabled === true,
    queueOrders: stored.queueOrders === true,
    morningTime: morningTime.catch(DEFAULT_BRIEF_SETTINGS.morningTime).parse(stored.morningTime),
    markets: markets.catch(DEFAULT_BRIEF_SETTINGS.markets).parse(stored.markets),
    kinds,
  }
}

export async function getBriefSettings(): Promise<BriefSettings> {
  const [row] = await getDb()
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.key, BRIEF_SETTINGS_KEY))
    .limit(1)
  if (!row) return DEFAULT_BRIEF_SETTINGS
  const parsed = storedSettings.safeParse(row.value)
  if (parsed.success) {
    return {
      ...DEFAULT_BRIEF_SETTINGS, ...parsed.data,
      kinds: { ...DEFAULT_BRIEF_SETTINGS.kinds, ...parsed.data.kinds },
    }
  }
  console.warn('[briefs] invalid settings, recovering valid fields', parsed.error.issues.map(issue => issue.path))
  return recoverSettings(row.value)
}

export async function saveBriefSettings(settings: BriefSettings): Promise<void> {
  await getDb()
    .insert(appSettings)
    .values({ key: BRIEF_SETTINGS_KEY, value: settings })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: settings, updatedAt: new Date() } })
}
