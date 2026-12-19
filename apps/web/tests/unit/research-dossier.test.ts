import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../server/db/repo', () => ({ getOwnerId: async () => 'u1' }))
vi.mock('../../server/lib/yahoo', () => ({
  resolveSymbol: vi.fn(async (s: string) =>
    s === 'BAD' ? { status: 'not_found' } : { status: 'resolved', symbol: 'US.NVDA', name: 'NVIDIA' }),
  getFinancialMetrics: vi.fn(async () => ({ pe: 30 })),
  getHistorical: vi.fn(async () => [{ year: 2025, revenue: 1 }]),
  getQuarterlyHistory: vi.fn(async () => [{ q: '2025Q4', eps: 1 }]),
  getEarningsInfo: vi.fn(async () => ({ nextEarningsDate: '2026-08-01' })),
  getInsiderTrades: vi.fn(async () => [{ name: 'CEO', shares: 100 }]),
  getDailyBars: vi.fn(async () => Array.from({ length: 260 }, (_, i) => ({
    time: '2025-01-01', open: 100 + i, high: 100 + i, low: 100 + i, close: 100 + i, volume: 1000,
  }))),
}))
vi.mock('../../server/lib/contextual-news', () => ({
  getContextualNews: vi.fn(async () => ({ ticker: [], macro: [], contextual: [] })),
}))
vi.mock('../../server/lib/holdings', () => ({
  getHoldingForSymbol: vi.fn(async () => ({ owned_quantity: 12, allocation_pct: 3.4 })),
}))
vi.mock('../../server/lib/agents/runs-query', () => ({
  getLatestRunForSymbol: vi.fn(async () => ({ runId: 'r1', status: 'complete', rating: 'BUY', confidence: 72, finishedAt: '2026-06-27T00:00:00Z' })),
  getRunAssessment: vi.fn(async () => ({ runId: 'r1', status: 'complete', rating: 'BUY', confidence: 72, rationale: 'strong', finishedAt: '2026-06-27T00:00:00Z' })),
}))
vi.mock('../../server/lib/search', () => ({ searchWithFallback: vi.fn(async () => [{ title: 'bio' }]) }))

let buildResearchDossier: typeof import('../../server/llm/research/dossier')['buildResearchDossier']
beforeEach(async () => {
  vi.clearAllMocks()
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = vi.fn(async () =>
    ({ ok: true, json: async () => ({ fair_value: 100, data_quality: 'full' }) }) as unknown as Response) as unknown as typeof fetch
  buildResearchDossier = (await import('../../server/llm/research/dossier')).buildResearchDossier
})

const baseOpts = { preset: 'research' as const, userId: 'u1', baseUrl: 'http://x', sessionCookie: 'session=abc' }

describe('buildResearchDossier', () => {
  it('returns an unresolved error for a bad symbol (no fabrication)', async () => {
    const d = await buildResearchDossier('BAD', baseOpts)
    expect(d).toMatchObject({ error: 'unresolved' })
  })
  it('aggregates all fast-profile sections and the latest agents verdict', async () => {
    const d = await buildResearchDossier('NVDA', baseOpts) as Awaited<ReturnType<typeof buildResearchDossier>> & { symbol: string }
    expect(d).toMatchObject({ symbol: 'US.NVDA', companyName: 'NVIDIA', preset: 'research' })
    const dossier = d as Extract<typeof d, { valuation: unknown }>
    expect(dossier.valuation.ok).toBe(true)
    expect(dossier.fundamentals.ok).toBe(true)
    expect(dossier.news.ok).toBe(true)
    expect(dossier.agentsVerdict.ok).toBe(true)
    expect(dossier.agentsVerdict.data?.rating).toBe('BUY')
    expect(dossier.dataQuality.missing).toEqual([])
  })
  it.each([
    ['2026-07-04T00:00:00Z', 7, true],
    ['2026-07-04T00:00:00.001Z', 7, false],
    ['2026-07-05T00:00:00Z', 8, false],
  ] as const)('reports verdict age and the seven-day cutoff at %s', async (now, age_days, within_7_days) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(now))
    try {
      const d = await buildResearchDossier('NVDA', baseOpts)
      expect(d).toMatchObject({ agentsVerdict: { ok: true, data: { rating: 'BUY', age_days, within_7_days } } })
    } finally {
      clock.mockRestore()
    }
  })
  it('never treats a failed fallback as a completed verdict', async () => {
    const rq = await import('../../server/lib/agents/runs-query')
    vi.mocked(rq.getLatestRunForSymbol).mockResolvedValueOnce({
      runId: 'r2', symbol: 'US.NVDA', status: 'failed', rating: null, confidence: null, originalRating: null,
      finishedAt: '2026-06-27T00:00:00Z',
    })
    const d = await buildResearchDossier('NVDA', baseOpts)
    expect(d).toMatchObject({ agentsVerdict: { ok: false, data: null } })
    expect(rq.getRunAssessment).not.toHaveBeenCalled()
  })
  it('includes a technicals snapshot and holdings context', async () => {
    const d = await buildResearchDossier('NVDA', baseOpts) as Extract<Awaited<ReturnType<typeof buildResearchDossier>>, { technicals: unknown }>
    expect(d.technicals.ok).toBe(true)
    expect((d.technicals.data as { trend?: string })?.trend).toBe('up')
    expect(d.holdings.ok).toBe(true)
    expect((d.holdings.data as { owned_quantity?: number })?.owned_quantity).toBe(12)
  })
  it('reports insider data as unavailable in the research tool and keeps a valid empty list', async () => {
    const { getInsiderTrades } = await import('../../server/lib/yahoo')
    const { ApiClient } = await import('../../server/llm/http')
    const { makeTools } = await import('../../server/llm/tools')
    vi.mocked(getInsiderTrades).mockResolvedValueOnce(null).mockResolvedValueOnce([])
    const tools = makeTools(new ApiClient({ baseUrl: baseOpts.baseUrl, bearer: 'test' }))
    const result = await tools.investment_research.execute!(
      { symbol: 'NVDA', preset: 'research' }, { toolCallId: 'research', messages: [] },
    )
    expect(result).toMatchObject({
      insider: { ok: false, data: null, note: expect.stringMatching(/insider.*unavailable/i) },
      dataQuality: { full: false, missing: ['insider'] },
    })
    expect(await buildResearchDossier('NVDA', baseOpts)).toMatchObject({
      insider: { ok: true, data: [] }, dataQuality: { full: true, missing: [] },
    })
  })
  it('degrades a failing source to ok:false with a note instead of throwing', async () => {
    const yahoo = await import('../../server/lib/yahoo')
    ;(yahoo.getFinancialMetrics as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom'))
    const d = await buildResearchDossier('NVDA', baseOpts) as Extract<Awaited<ReturnType<typeof buildResearchDossier>>, { fundamentals: unknown }>
    expect(d.fundamentals.ok).toBe(false)
    expect(d.dataQuality.missing).toContain('fundamentals')
  })
  it('notes when there is no recent agents run', async () => {
    const rq = await import('../../server/lib/agents/runs-query')
    ;(rq.getLatestRunForSymbol as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null)
    const d = await buildResearchDossier('NVDA', baseOpts) as Extract<Awaited<ReturnType<typeof buildResearchDossier>>, { agentsVerdict: unknown }>
    expect(d.agentsVerdict.ok).toBe(false)
    expect(d.agentsVerdict.note).toMatch(/run the agents/i)
  })
  it('adds a managementWeb section for the management preset', async () => {
    const d = await buildResearchDossier('NVDA', { ...baseOpts, preset: 'management', person: 'Jensen Huang' }) as Extract<Awaited<ReturnType<typeof buildResearchDossier>>, { managementWeb?: unknown }>
    expect(d.managementWeb).toMatchObject({ ok: true, data: [{ title: 'bio' }] })
    const { searchWithFallback } = await import('../../server/lib/search')
    expect(searchWithFallback).toHaveBeenCalledWith('web', expect.stringContaining('Jensen Huang NVIDIA'), 10)
  })
  it('keeps web search out of other dossier presets', async () => {
    const { searchWithFallback } = await import('../../server/lib/search')
    for (const preset of ['research', 'team', 'series'] as const) await buildResearchDossier('NVDA', { ...baseOpts, preset })
    expect(searchWithFallback).not.toHaveBeenCalled()
  })
})
