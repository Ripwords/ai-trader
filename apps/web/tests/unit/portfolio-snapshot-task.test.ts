import { createApp, toPlainHandler } from 'h3'
import { expect, it, vi } from 'vitest'
import route from '../../server/api/portfolio/capture-snapshot.post'

const netWorth = vi.hoisted(() => vi.fn())
const investments = vi.hoisted(() => vi.fn())
vi.mock('../../server/lib/portfolio-history', () => ({ capturePortfolioSnapshot: netWorth }))
vi.mock('../../server/lib/investment-history', () => ({
  captureInvestmentSnapshot: investments,
  withDeadline: <T>(p: Promise<T>) => p,
}))
vi.mock('../../server/lib/scheduler', () => ({ createScheduledJob: (_: string, fn: () => Promise<void>) => fn }))
vi.stubGlobal('defineTask', (task: unknown) => task)

function autoCapture() {
  const page = toPlainHandler(createApp().use(route))
  return page({
    method: 'POST', path: '/', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: 'auto' }),
  })
}

it('shares the daily auto capture with a simultaneous portfolio page load', async () => {
  const task = (await import('../../server/tasks/portfolio/snapshot')).default
  let release!: () => void
  investments.mockReturnValue(new Promise<void>(resolve => { release = resolve }))
  netWorth.mockResolvedValue({ source: 'auto', skipped: true })
  const page = autoCapture()
  await vi.waitFor(() => expect(investments).toHaveBeenCalledWith('auto'))
  const job = task.run({ name: 'portfolio:snapshot', context: {}, payload: {} })
  release()
  await Promise.all([page, job])
  expect(investments).toHaveBeenCalledOnce()
  expect(netWorth).toHaveBeenCalledExactlyOnceWith('auto')
})

it('reports an investment failure to the task while returning the net worth to the page', async () => {
  const task = (await import('../../server/tasks/portfolio/snapshot')).default
  investments.mockRejectedValue(new Error('missing FX'))
  netWorth.mockResolvedValue({ source: 'auto', skipped: true })
  const response = await autoCapture()
  expect(response.status).toBe(200)
  expect(JSON.parse(String(response.body))).toMatchObject({ skipped: true, investments: null, investmentsError: 'missing FX' })
  await expect(task.run({ name: 'portfolio:snapshot', context: {}, payload: {} })).rejects.toThrow('missing FX')
})

it('keeps the 503 for net worth failures and releases the shared capture guard', async () => {
  const { captureSnapshot } = await import('../../server/lib/portfolio-capture')
  investments.mockResolvedValue({ skipped: false })
  netWorth.mockRejectedValueOnce(new Error('net worth unavailable'))
  const response = await autoCapture()
  expect(response.status).toBe(503)
  expect(response.statusText).toBe('net worth unavailable')
  netWorth.mockResolvedValueOnce({ source: 'auto', skipped: false })
  await expect(captureSnapshot('auto')).resolves.toMatchObject({ skipped: false, investmentsError: null })
})
