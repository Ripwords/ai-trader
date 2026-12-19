import { expect, it, vi } from 'vitest'
import { createFakeDb } from './support/fake-db'
import { idea, ideaQuote, NOW } from '../fixtures/briefs'
import { liveSources } from '../../server/lib/briefs/gather'
import { getScreenPage, getScreenDetails } from '../../server/lib/yahoo'

const rows = vi.hoisted(() => vi.fn())
const yahoo = vi.hoisted(() => ({ screener: vi.fn(), quoteSummary: vi.fn() }))
vi.mock('../../db/client', () => ({ getDb: () => createFakeDb(rows).db }))
vi.mock('yahoo-finance2', () => ({ default: class {
  screener = yahoo.screener
  quoteSummary = yahoo.quoteSummary
} }))

it('uses published recommendations including repeats, adverse debates and rejected orders', async () => {
  const lists: Record<string, unknown[]> = {
    briefs: [{ calls: [{ symbol: 'ONE', action: 'buy' }, { symbol: 'TWO', action: 'hold' }, { symbol: 'AAA', action: 'no_view' }] }],
    agent_runs: [{ symbol: 'THREE', rating: 'hold' }, { symbol: 'FOUR', rating: 'strong-buy' }, { symbol: 'FIVE', rating: 'buy' }],
    order_proposals: [{ symbol: 'SIX' }],
  }
  rows.mockImplementation((table: string) => lists[table] ?? [])
  expect(await liveSources().ideaExclusions(NOW)).toEqual(['ONE', 'THREE', 'SIX'])
})

it('checks the completion record so a missing row cannot look like a successful empty day', async () => {
  rows.mockImplementation(() => [{ value: { night: NOW.toISOString(), attempts: 1 } }])
  expect(await liveSources().ideaScreen()).toBeNull()
  const mark = [{ value: { at: NOW.toISOString(), count: 1, night: '2026-12-19T21:25:00Z', attempts: 2 } }]
  rows.mockImplementation((table: string) => table === 'app_settings' ? mark : [])
  expect(await liveSources().ideaScreen()).toBeNull()
  rows.mockImplementation((table: string) => table === 'app_settings' ? mark : [idea('ABC')])
  expect(await liveSources().ideaScreen()).toEqual({ at: NOW, candidates: [idea('ABC')] })
})

it('sends only screen parameters to Yahoo and loads revisions with the company figures', async () => {
  yahoo.screener.mockResolvedValue({ start: 25, total: 26, quotes: [ideaQuote('ABC')] })
  await getScreenPage('undervalued_large_caps', 25)
  expect(yahoo.screener).toHaveBeenCalledWith({ scrIds: 'undervalued_large_caps', count: 25, start: 25 }, undefined, { validateResult: false })
  await expect(getScreenPage('undervalued_large_caps', 0)).rejects.toThrow(/wrong screen page/i)
  yahoo.quoteSummary.mockResolvedValue({
    price: { symbol: 'ABC' }, assetProfile: { sector: 'Technology', industry: 'Software', country: 'United States' }, financialData: { freeCashflow: 2e9, financialCurrency: 'USD' },
    earningsTrend: { trend: [{ period: '0y', epsTrend: { current: 2, '30daysAgo': 1.9, '90daysAgo': 1.8 } }] },
  })
  expect(await getScreenDetails('US.ABC')).toMatchObject({ sector: 'Technology', freeCashFlow: 2e9, current: 2, d30: 1.9, d90: 1.8 })
  expect(await getScreenDetails('US.WRONG')).toBeNull()
})
