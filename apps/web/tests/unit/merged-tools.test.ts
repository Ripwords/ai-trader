import type { ToolSet } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '../../server/llm/http'
import { makeTools } from '../../server/llm/tools'
import { searchWithFallback } from '../../server/lib/search'
import { buildResearchDossier } from '../../server/llm/research/dossier'
import { buildThesisSummary } from '../../server/llm/research/thesis'

vi.mock('../../server/lib/search', () => ({ searchWithFallback: vi.fn(async () => []) }))
vi.mock('../../server/db/repo', () => ({ getOwnerId: async () => 'owner' }))
vi.mock('../../server/llm/research/dossier', () => ({ buildResearchDossier: vi.fn() }))
vi.mock('../../server/llm/research/thesis', () => ({ buildThesisSummary: vi.fn() }))
vi.mock('../../server/lib/yahoo', () => ({
  resolveSymbol: async (symbol: string) => symbol === 'NVDA'
    ? { status: 'resolved', symbol: 'US.NVDA', name: 'NVIDIA' }
    : { status: 'not_found' },
  getFinancialMetrics: async () => ({ pe: 30 }),
}))
vi.mock('../../server/lib/contextual-news', () => ({ getContextualNews: async () => ({ ticker: [] }) }))

const tools: ToolSet = makeTools({} as ApiClient)
const run = (name: string, input: Record<string, unknown>) =>
  tools[name]!.execute!(input, { toolCallId: 'c', messages: [] })

beforeEach(() => vi.clearAllMocks())

describe('search_web', () => {
  it('keeps web defaults and passes the news mode and result limit to the provider', async () => {
    expect(await run('search_web', { query: 'EPS' })).toEqual({ results: [] })
    expect(searchWithFallback).toHaveBeenCalledWith('web', 'EPS', 5)
    await run('search_web', { query: 'rates', kind: 'news', maxResults: 12 })
    expect(searchWithFallback).toHaveBeenCalledWith('news', 'rates', 12)
  })
})

describe('research_get', () => {
  it.each([['NVDA', 'US.NVDA'], ['unknown', 'unknown']])('looks up history for %s without fetching a verdict', async (symbol, stored) => {
    const history = { symbol: stored, latest: null, history: [], confidenceTrend: 'n/a', staleness: 'none' } as const
    vi.mocked(buildThesisSummary).mockResolvedValueOnce({ ...history, history: [] })
    expect(await run('research_get', { view: 'history', symbol })).toEqual(history)
    expect(buildThesisSummary).toHaveBeenCalledWith('owner', stored)
  })

  it.each([{}, { symbol: ' ' }, { symbol: 'NVDA', runId: 'r' }])('refuses ambiguous history requests %j', async (args) => {
    await expect(run('research_get', { view: 'history', ...args })).rejects.toThrow(/history requires symbol/i)
    expect(buildThesisSummary).not.toHaveBeenCalled()
  })
})

describe('investment_research', () => {
  it.each([
    { preset: 'research' },
    { preset: 'team' },
    { preset: 'series', part: 2 },
    { preset: 'management', person: 'Jensen Huang' },
  ])('passes memo options to the dossier for $preset', async (args) => {
    await run('investment_research', { ...args, symbol: 'NVDA' })
    expect(buildResearchDossier).toHaveBeenCalledWith('NVDA', expect.objectContaining({ ...args, userId: 'owner' }))
  })

  it.each([
    {}, { symbol: ' ' }, { symbol: 'NVDA', question: 'why?' }, { preset: 'question' },
    { preset: 'question', question: ' ' }, { preset: 'question', question: 'why?', person: 'A' },
    { preset: 'question', question: 'why?', part: 2 },
  ])('rejects invalid combinations %j even on direct calls', async (args) => {
    await expect(run('investment_research', args)).rejects.toThrow(/question/)
    expect(buildResearchDossier).not.toHaveBeenCalled()
  })

  it('answers without a ticker, with an unresolved ticker or after a failed valuation without building a dossier', async () => {
    const args = { preset: 'question', question: 'is growth priced in?' }
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    try {
      expect(await run('investment_research', args)).toMatchObject({ symbol: null, question: args.question })
      expect(await run('investment_research', { ...args, symbol: 'unknown' })).toMatchObject({ symbol: null })
      expect(await run('investment_research', { ...args, symbol: 'NVDA' })).toMatchObject({
        symbol: 'US.NVDA', fundamentals: { pe: 30 }, valuation: null, news: { ticker: [] },
      })
      expect(buildResearchDossier).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
