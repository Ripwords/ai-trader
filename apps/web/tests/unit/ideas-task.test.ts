import { afterEach, expect, it, vi } from 'vitest'
import { ideaQuote, ideaDetails, NOW } from '../fixtures/briefs'

vi.stubGlobal('defineTask', (task: unknown) => task)
const { runScreen, nextAttempt } = await import('../../server/tasks/ideas/screen')
afterEach(() => { vi.useRealTimers() })

it('paces the pages and records even a successful empty screen', async () => {
  vi.useFakeTimers({ now: NOW })
  const times: number[] = []
  const save = vi.fn()
  const work = runScreen({
    page: async () => { times.push(Date.now()); return { total: 0, quotes: [] } },
    details: vi.fn(), save,
  }, NOW, [])
  await vi.runAllTimersAsync()
  await work
  expect(times).toHaveLength(4)
  expect(times[2]! - times[0]!).toBeGreaterThanOrEqual(2000)
  expect(save).toHaveBeenCalledWith([], NOW)
})

it('stops after repeated throttling and leaves the last list intact', async () => {
  vi.useFakeTimers({ now: NOW })
  const page = vi.fn().mockRejectedValue(new Error('HTTP 429 Too Many Requests'))
  const save = vi.fn()
  const work = expect(runScreen({ page, details: vi.fn(), save }, NOW, [])).rejects.toThrow(/429/)
  await vi.runAllTimersAsync()
  await work
  expect(page).toHaveBeenCalledTimes(2)
  expect(save).not.toHaveBeenCalled()
})

it('also handles Yahoo HTTP errors with a numeric code during enrichment and spaces the retry', async () => {
  vi.useFakeTimers({ now: NOW })
  const details = vi.fn().mockRejectedValueOnce(Object.assign(new Error('limited'), { code: 429 })).mockResolvedValue(ideaDetails())
  const save = vi.fn()
  const work = runScreen({ page: async () => ({ total: 1, quotes: [ideaQuote('ABC')] }), details, save }, NOW, [])
  await vi.runAllTimersAsync()
  await work
  expect(details).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenCalledWith([expect.objectContaining({ symbol: 'US.ABC' })], NOW)
  expect(Date.now() - +NOW).toBeGreaterThanOrEqual(8000)
})

it('does not publish a partial list when Yahoo stops returning pages', async () => {
  const save = vi.fn()
  await expect(runScreen({ page: async () => ({ total: 10, quotes: [] }), details: vi.fn(), save }, new Date(), [])).rejects.toThrow(/incomplete/i)
  expect(save).not.toHaveBeenCalled()
})

const quotes = ['AAA', 'BBB', 'CCC'].map(ideaQuote)
const page = async () => ({ total: quotes.length, quotes })

it('skips one failed read in three and paces all details', async () => {
  vi.useFakeTimers({ now: NOW })
  const times: number[] = []
  const details = async (symbol: string) => {
    times.push(Date.now() - +NOW)
    if (symbol === 'US.BBB') throw new Error('Yahoo unavailable')
    return ideaDetails()
  }
  const save = vi.fn()
  const work = runScreen({ page, details, save }, NOW, [])
  await vi.runAllTimersAsync()
  await work
  expect(times).toEqual([4000, 5000, 6000])
  expect(save.mock.calls[0]![0]).toMatchObject([{ symbol: 'US.AAA' }, { symbol: 'US.CCC' }])
})

it('finishes the reads but rejects the list if more than a third failed', async () => {
  vi.useFakeTimers({ now: NOW })
  const details = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(null).mockResolvedValue(ideaDetails())
  const save = vi.fn()
  const work = expect(runScreen({ page, details, save }, NOW, [])).rejects.toThrow(/details/i)
  await vi.runAllTimersAsync()
  await work
  expect(details).toHaveBeenCalledTimes(3)
  expect(save).not.toHaveBeenCalled()
})

it('aborts enrichment immediately on a second 429', async () => {
  vi.useFakeTimers({ now: NOW })
  const details = vi.fn().mockRejectedValueOnce({ code: 429 }).mockRejectedValue(new Error('HTTP 429'))
  const save = vi.fn()
  const work = expect(runScreen({ page, details, save }, NOW, [])).rejects.toThrow(/429/)
  await vi.runAllTimersAsync()
  await work
  expect(details).toHaveBeenCalledTimes(2)
  expect(save).not.toHaveBeenCalled()
})

it('starts on the first day and limits attempts across midnight until the next 21:25 UTC', () => {
  const before = new Date('2026-12-19T21:24:59Z')
  const due = new Date('2026-12-19T21:25:00Z')
  const first = nextAttempt({}, NOW)
  expect(first).toMatchObject({ attempts: 1 })
  const second = nextAttempt(first, new Date('2026-12-19T00:25:00Z'))
  expect(second).toMatchObject({ attempts: 2 })
  const third = nextAttempt(second, new Date('2026-12-19T01:25:00Z'))
  expect(third).toMatchObject({ attempts: 3 })
  expect(nextAttempt(third, before)).toBeNull()
  expect(nextAttempt(third, due)).toMatchObject({ attempts: 1 })
  const success = { at: NOW.toISOString(), count: 0 }
  expect(nextAttempt(success, before)).toBeNull()
  expect(nextAttempt(success, due)).toMatchObject({ ...success, attempts: 1 })
  expect(nextAttempt({ at: due.toISOString(), count: 15 }, due)).toBeNull()
})

it('never counts a failed hard filter as a failed request', async () => {
  vi.useFakeTimers({ now: NOW })
  const details = vi.fn().mockResolvedValue({ ...ideaDetails(), sector: 'Energy' })
  const save = vi.fn()
  const work = runScreen({ page, details, save }, NOW, [])
  await vi.runAllTimersAsync()
  await work
  expect(save).toHaveBeenCalledWith([], NOW)
})

it('stops at the eight-minute deadline even in the middle of a details read', async () => {
  vi.useFakeTimers({ now: NOW })
  const controller = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
  const details = vi.fn(async () => {
    controller.abort(new Error('Deadline reached'))
    return ideaDetails()
  })
  const save = vi.fn()
  try {
    const work = expect(runScreen({ page, details, save }, NOW, [])).rejects.toThrow(/deadline/i)
    await vi.runAllTimersAsync()
    await work
    expect(timeout).toHaveBeenCalledWith(8 * 60_000)
    expect(details).toHaveBeenCalledTimes(1)
    expect(save).not.toHaveBeenCalled()
  }
  finally {
    timeout.mockRestore()
  }
})
