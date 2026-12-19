import { requestMorningBrief } from '../../lib/briefs/read'
import { getBriefSettings } from '../../lib/briefs/settings'
import { getNotificationSettings } from '../../lib/notification-settings'

/** Adds a morning brief for the next briefs:run tick. One at a time; asking again returns the one in progress. */
export default defineEventHandler(async () => {
  const [{ enabled }, { timezone }] = await Promise.all([getBriefSettings(), getNotificationSettings()])
  if (!enabled) throw createError({ statusCode: 409, statusMessage: 'Briefs are turned off in Settings.' })
  return requestMorningBrief(timezone)
})
