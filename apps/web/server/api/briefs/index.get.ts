import { z } from 'zod'
import { BRIEF_KINDS } from '../../../types/briefs'
import { listBriefPage } from '../../lib/briefs/read'
import { getNotificationSettings } from '../../lib/notification-settings'

const querySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  kind: z.enum(BRIEF_KINDS).optional(),
})

export default defineEventHandler(async (event) => {
  const { page, kind } = await getValidatedQuery(event, querySchema.parse)
  const [list, { timezone }] = await Promise.all([listBriefPage(page, kind ?? null), getNotificationSettings()])
  return { ...list, timezone }
})
