import { z } from 'zod'

// Settings → Models. What API-billed AI calls may cost per day, everything together.

export const MAX_DAILY_LIMIT_USD = 1000

export const aiSpendingSchema = z.object({
  /** 0 refuses every call billed to an API key. */
  dailyLimitUsd: z.number().min(0).max(MAX_DAILY_LIMIT_USD),
})

export type AiSpendingSettings = z.infer<typeof aiSpendingSchema>

export const DEFAULT_AI_SPENDING: AiSpendingSettings = { dailyLimitUsd: 5 }

export interface AiSpendToday {
  /** Since midnight in the zone set for notifications. Unpriced calls are charged at a high fallback rate. */
  spentUsd: number
  limitUsd: number
}
