import { captureSnapshot } from '../../lib/portfolio-capture'
import { createScheduledJob } from '../../lib/scheduler'

const job = createScheduledJob('portfolio:snapshot', async () => {
  const { investmentsError } = await captureSnapshot('auto')
  if (investmentsError) throw new Error(investmentsError)
}, { timeoutMs: 2 * 60_000 })

export default defineTask({
  meta: { name: 'portfolio:snapshot', description: 'Capture daily net worth and investments' },
  async run() {
    await job()
    return { result: 'ok' }
  },
})
