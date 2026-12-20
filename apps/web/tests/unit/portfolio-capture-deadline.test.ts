import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { captureSnapshot } from '../../server/lib/portfolio-capture'

const read = vi.hoisted(() => vi.fn())
const returning = vi.hoisted(() => vi.fn())
vi.mock('../../server/lib/holdings', () => ({ getFullPortfolio: read }))
vi.mock('../../server/lib/investment-history', async original => ({
  ...await original<typeof import('../../server/lib/investment-history')>(),
  captureInvestmentSnapshot: async () => null,
}))
vi.mock('../../db/client', () => ({
  getDb: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    insert: () => ({ values: () => ({ onConflictDoNothing: () => ({ returning }) }) }),
  }),
}))

const full = { ghostfolio_status: 'ok', net_worth_total: 50, positions: [], accounts: [] }
const rows = [{ id: 'snapshot', capturedAt: new Date() }]

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  read.mockResolvedValue(full)
  returning.mockResolvedValue(rows)
})
afterEach(() => { vi.useRealTimers() })

it('cannot insert after a timed-out read and a successful retry', async () => {
  const slow = Promise.withResolvers<typeof full>()
  read.mockReturnValueOnce(slow.promise)
  const failed = expect(captureSnapshot('auto')).rejects.toThrow('net worth read timed out')
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
  await vi.advanceTimersByTimeAsync(60_000)
  await failed
  await captureSnapshot('auto')
  slow.resolve(full)
  await vi.advanceTimersByTimeAsync(0)
  expect(returning).toHaveBeenCalledOnce()
})

it('shares a slow insert until it finishes', async () => {
  const slow = Promise.withResolvers<typeof rows>()
  returning.mockReturnValueOnce(slow.promise)
  const first = captureSnapshot('auto')
  const completed = expect(first).resolves.toMatchObject({ id: 'snapshot' })
  await vi.waitFor(() => expect(returning).toHaveBeenCalledOnce())
  await vi.advanceTimersByTimeAsync(60_000)
  const next = captureSnapshot('auto')
  slow.resolve(rows)
  await completed
  expect(next).toBe(first)
})
