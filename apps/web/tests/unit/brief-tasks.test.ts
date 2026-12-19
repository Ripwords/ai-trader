import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createFakeDb } from './support/fake-db'
import { DEFAULT_BRIEF_SETTINGS } from '../../types/briefs'

const store = vi.hoisted(() => ({
  claimBrief: vi.fn(), failBrief: vi.fn(), finishBrief: vi.fn(), planBriefs: vi.fn(),
  renewBriefLease: vi.fn(), skipBrief: vi.fn(), LEASE_MS: 300_000,
}))
const snapshots = vi.hoisted(() => vi.fn())
vi.mock('../../db/client', () => ({ getDb: () => createFakeDb(snapshots).db }))
const portfolio = vi.hoisted(() => vi.fn())
const grade = vi.hoisted(() => vi.fn())
const settings = vi.hoisted(() => vi.fn())
vi.mock('../../server/lib/briefs/store', () => store)
vi.mock('../../server/lib/investment-portfolio', () => ({ getInvestmentPortfolio: portfolio }))
vi.mock('../../server/lib/briefs/scorecard', () => ({ gradeMaturedCalls: grade }))
vi.mock('../../server/lib/briefs/settings', () => ({ getBriefSettings: settings }))
vi.mock('../../server/lib/notification-settings', () => ({ getNotificationSettings: async () => ({ timezone: 'UTC' }) }))
vi.mock('../../server/lib/scheduler', () => ({ createScheduledJob: (_: string, fn: () => Promise<void>) => fn }))

vi.stubGlobal('defineTask', (task: unknown) => task)
let runBriefTick: typeof import('../../server/tasks/briefs/run').runBriefTick
const brief = { id: 'id', claimGeneration: 1, leaseUntil: new Date('2026-03-09T13:55Z') }

beforeEach(async () => {
  vi.resetModules()
  runBriefTick = (await import('../../server/tasks/briefs/run')).runBriefTick
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-03-09T13:50Z'))
  snapshots.mockReturnValue([])
  settings.mockResolvedValue(DEFAULT_BRIEF_SETTINGS)
  portfolio.mockResolvedValue({ status: 'ok', positions: [{ symbol: 'US.X', qty: 1 }, { symbol: 'HK.Y', qty: 0 }] })
  store.claimBrief.mockResolvedValue(brief)
  store.renewBriefLease.mockResolvedValue(true)
})
afterEach(() => { vi.useRealTimers() })

it('plans the held market, renews until the runner skips a holiday and clears its timer', async () => {
  await runBriefTick(async (row, deps) => {
    expect(row).toBe(brief)
    await vi.advanceTimersByTimeAsync(180_000)
    await deps.skip('holiday')
  })
  expect(store.planBriefs.mock.calls[0]?.[0].due.map((s: { slotKey: string }) => s.slotKey)).toEqual(['market_open:US:2026-03-09'])
  expect(store.renewBriefLease).toHaveBeenCalledWith(brief, new Date('2026-03-09T13:51:40Z'))
  expect(store.skipBrief).toHaveBeenCalledWith(brief, 'holiday')
  expect(vi.getTimerCount()).toBe(0)
})

it('uses the latest snapshot under 36 hours old even when a live read is cached', async () => {
  await runBriefTick(vi.fn())
  snapshots.mockReturnValue([{
    capturedAt: new Date(Date.now() - 36 * 3_600_000 + 1),
    positions: [{ symbol: 'HK.Y', qty: 1 }, { symbol: 'US.X', qty: 0 }],
  }])
  await runBriefTick(vi.fn())
  expect(snapshots).toHaveBeenCalledWith('investment_snapshots')
  expect(portfolio).toHaveBeenCalledOnce()
  const plan = store.planBriefs.mock.calls[1]?.[0]
  expect(plan.due).toEqual([expect.objectContaining({ market: 'HK', kind: 'market_close' })])
})

it.each([false, true])('reads live at most twice in 60 ticks with a stale snapshot (failure %s)', async (failure) => {
  snapshots.mockReturnValue([{ capturedAt: new Date(Date.now() - 36 * 3_600_000), positions: [] }])
  if (failure) portfolio.mockRejectedValue(new Error('offline'))
  store.claimBrief.mockResolvedValue(null)
  for (let minute = 0; minute < 60; minute++) {
    const tick = runBriefTick(vi.fn())
    if (failure) await expect(tick).rejects.toThrow('offline')
    else await tick
    expect(portfolio).toHaveBeenCalledTimes(minute < 30 ? 1 : 2)
    await vi.advanceTimersByTimeAsync(60_000)
  }
  expect(store.claimBrief).toHaveBeenCalledTimes(60)
})

it('aborts at the deadline and waits for cleanup before releasing the slot', async () => {
  let settle!: () => void
  const aborted = vi.fn()
  const tick = runBriefTick(async (_, deps) => {
    deps.signal.addEventListener('abort', aborted)
    await new Promise<void>(resolve => { settle = resolve })
    await deps.skip('too late')
  })
  const failed = expect(tick).rejects.toThrow('timed out')
  await vi.advanceTimersByTimeAsync(15 * 60_000)
  expect(aborted).toHaveBeenCalledOnce()
  expect(store.failBrief).not.toHaveBeenCalled()
  settle()
  await failed
  expect(store.skipBrief).not.toHaveBeenCalled()
  expect(store.failBrief).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('releases a stuck runner only after the 30-second grace period', async () => {
  const tick = runBriefTick(() => new Promise(() => {}))
  const failed = expect(tick).rejects.toThrow('timed out')
  await vi.advanceTimersByTimeAsync(15 * 60_000 + 29_999)
  expect(store.failBrief).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await failed
  expect(store.failBrief).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('aborts when renewal loses the lease and blocks publication', async () => {
  store.renewBriefLease.mockResolvedValue(false)
  const aborted = vi.fn()
  const tick = runBriefTick(async (_, deps) => {
    await new Promise<void>(resolve => deps.signal.addEventListener('abort', () => {
      aborted()
      resolve()
    }))
    await deps.finish({ content: { headline: 'test', summary: 'test', developments: [], calls: [], watch: [], gaps: [] }, sources: [] }, vi.fn())
  })
  const failed = expect(tick).rejects.toThrow('lease')
  await vi.advanceTimersByTimeAsync(store.LEASE_MS / 3)
  expect(aborted).toHaveBeenCalledOnce()
  await failed
  expect(store.finishBrief).not.toHaveBeenCalled()
  expect(store.failBrief).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('aborts at the last confirmed expiry if renewal hangs', async () => {
  store.renewBriefLease.mockReturnValue(new Promise(() => {}))
  const tick = runBriefTick(async (_, { signal }) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()))
  })
  const failed = expect(tick).rejects.toThrow('lease')
  await vi.advanceTimersByTimeAsync(store.LEASE_MS)
  await failed
  expect(store.failBrief).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('fails a thrown run through the original lease', async () => {
  await expect(runBriefTick(async () => { throw new Error('bad input') })).rejects.toThrow('bad input')
  expect(store.failBrief).toHaveBeenCalledWith(brief, 'bad input')
})

it('does not claim or fetch positions while disabled', async () => {
  settings.mockResolvedValue({ ...DEFAULT_BRIEF_SETTINGS, enabled: false })
  await runBriefTick(vi.fn())
  expect(store.claimBrief).not.toHaveBeenCalled()
  expect(portfolio).not.toHaveBeenCalled()
})

it('invokes the daily grading runner', async () => {
  const task = (await import('../../server/tasks/calls/grade')).default
  await task.run({ name: 'calls:grade', payload: {}, context: {} })
  expect(grade).toHaveBeenCalledOnce()
})
