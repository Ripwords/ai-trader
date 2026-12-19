import { eq } from 'drizzle-orm'
import { getDb } from '../../../db/client'
import { appSettings } from '../../../db/schema'
import { briefSettingsSchema, DEFAULT_BRIEF_SETTINGS, type BriefSettings } from '../../../types/briefs'

export const BRIEF_SETTINGS_KEY = 'briefs'

export async function getBriefSettings(): Promise<BriefSettings> {
  const [row] = await getDb()
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.key, BRIEF_SETTINGS_KEY))
    .limit(1)
  const stored = row?.value
  if (!stored || typeof stored !== 'object') return DEFAULT_BRIEF_SETTINGS
  const kinds = 'kinds' in stored && stored.kinds && typeof stored.kinds === 'object'
    ? { ...DEFAULT_BRIEF_SETTINGS.kinds, ...stored.kinds }
    : DEFAULT_BRIEF_SETTINGS.kinds
  const parsed = briefSettingsSchema.safeParse({ ...DEFAULT_BRIEF_SETTINGS, ...stored, kinds })
  return parsed.success ? parsed.data : DEFAULT_BRIEF_SETTINGS
}

export async function saveBriefSettings(settings: BriefSettings): Promise<void> {
  await getDb()
    .insert(appSettings)
    .values({ key: BRIEF_SETTINGS_KEY, value: settings })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: settings, updatedAt: new Date() } })
}
