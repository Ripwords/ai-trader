import { z } from 'zod'
import { getBriefDetail } from '../../lib/briefs/read'
import { getBriefSettings } from '../../lib/briefs/settings'
import { getNotificationSettings } from '../../lib/notification-settings'

export default defineEventHandler(async (event) => {
  const id = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!id.success) throw createError({ statusCode: 400, statusMessage: 'not a brief id' })
  const [brief, { timezone }] = await Promise.all([getBriefDetail(id.data), getNotificationSettings()])
  if (!brief) throw createError({ statusCode: 404, statusMessage: 'brief not found' })
  if (brief.status === 'pending' && !(await getBriefSettings()).enabled) return { ...brief, timezone, paused: true }
  return { ...brief, timezone }
})
