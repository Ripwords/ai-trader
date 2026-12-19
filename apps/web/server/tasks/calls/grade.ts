import { gradeMaturedCalls } from '../../lib/briefs/scorecard'
import { createScheduledJob } from '../../lib/scheduler'

const job = createScheduledJob('calls:grade', async () => {
  await gradeMaturedCalls()
}, { timeoutMs: 15 * 60_000 })

export default defineTask({
  meta: { name: 'calls:grade', description: 'Grade matured advice calls against their listing benchmarks' },
  async run() {
    await job()
    return { result: 'ok' }
  },
})
