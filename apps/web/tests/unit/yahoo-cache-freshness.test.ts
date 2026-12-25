import { beforeEach, describe, expect, it, vi } from 'vitest'

interface Options { group?: string, name?: string, swr?: boolean }

const caches: Options[] = []

vi.mock('yahoo-finance2', () => ({ default: class {} }))

beforeEach(() => {
  vi.resetModules()
  caches.length = 0
  vi.stubGlobal('defineCachedFunction', (fn: unknown, opts: Options) => {
    caches.push(opts)
    return fn
  })
})

// Nitro serves an expired entry first and refreshes behind it unless `swr` is
// false. A ticker nobody opened for a week was valued on last week's price.
describe('market data caches', () => {
  it('never return an expired Yahoo figure as the current one', async () => {
    await import('../../server/lib/yahoo')
    const stale = caches.filter(c => c.swr !== false).map(c => c.group ?? c.name)
    expect(caches.length).toBeGreaterThan(8)
    expect(stale).toEqual(['search'])
  })

  it.each([
    ['cash flow', '../../server/lib/cashflow-series'],
    ['SEC filings', '../../server/lib/sec-edgar'],
    ['earnings surprise', '../../server/lib/earnings-surprise'],
    ['risk report prices', '../../server/lib/risk-report'],
  ])('never return an expired %s entry', async (_name, path) => {
    await import(path)
    expect(caches.length).toBeGreaterThan(0)
    expect(caches.filter(c => c.swr !== false).map(c => c.group ?? c.name).filter(n => n !== 'search')).toEqual([])
  })
})
