import { eq } from 'drizzle-orm'
import { getDb } from '../../db/client'
import { appSettings } from '../../db/schema'
import { aiSpendingSchema, DEFAULT_AI_SPENDING, type AiSpendingSettings, type AiSpendToday } from '../../types/ai-spending'
import { getApiSpendToday } from '../db/repo'
import { getNotificationSettings } from './notification-settings'

export const AI_SPENDING_KEY = 'ai_spending'

/** The stored limit; a missing or corrupt row reads as the default, never as no limit. */
export async function getAiSpendingSettings(): Promise<AiSpendingSettings> {
  const rows = await getDb()
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.key, AI_SPENDING_KEY))
    .limit(1)
  const parsed = aiSpendingSchema.safeParse(rows[0]?.value)
  return parsed.success ? parsed.data : DEFAULT_AI_SPENDING
}

export async function saveAiSpendingSettings(settings: AiSpendingSettings): Promise<void> {
  await getDb()
    .insert(appSettings)
    .values({ key: AI_SPENDING_KEY, value: settings })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: settings, updatedAt: new Date() } })
}

/** Throws when either figure cannot be read, so a paid call is refused rather than made unchecked. */
export async function getAiSpendToday(): Promise<AiSpendToday> {
  const [{ dailyLimitUsd }, { timezone }] = await Promise.all([getAiSpendingSettings(), getNotificationSettings()])
  return { spentUsd: await getApiSpendToday(timezone), limitUsd: dailyLimitUsd }
}
