import { getBriefSettings } from '../../lib/briefs/settings'
import { getNotificationSettings } from '../../lib/notification-settings'

export default defineEventHandler(async () => {
  const [settings, { timezone }] = await Promise.all([getBriefSettings(), getNotificationSettings()])
  return { settings, timezone }
})
