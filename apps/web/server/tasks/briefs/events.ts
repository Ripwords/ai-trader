import { runEventChecks } from '../../lib/briefs/events'
import { queueBriefOrders, sweepResponses } from '../../lib/briefs/orders'
import { getBriefSettings } from '../../lib/briefs/settings'
import { getNotificationSettings } from '../../lib/notification-settings'
import { createScheduledJob } from '../../lib/scheduler'

const job = createScheduledJob('briefs:events', async () => {
  const [settings, { timezone }] = await Promise.all([getBriefSettings(), getNotificationSettings()])
  const now = new Date()
  const results = await Promise.allSettled([runEventChecks(settings, timezone, now), sweepResponses(), queueBriefOrders(now)])
  for (const result of results) if (result.status === 'rejected') throw result.reason
}, { timeoutMs: 4 * 60_000 })

export default defineTask({
  meta: { name: 'briefs:events', description: 'Check holding events and reconcile brief proposals' },
  async run() {
    await job()
    return { result: 'ok' }
  },
})
