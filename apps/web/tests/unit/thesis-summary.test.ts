import { describe, it, expect } from 'vitest'
import { summarizeThesis } from '../../server/llm/research/thesis'

const now = Date.parse('2026-06-28T00:00:00Z')

describe('summarizeThesis', () => {
  it('reports none/empty for a symbol with no runs', () => {
    const s = summarizeThesis('NVDA', [], now)
    expect(s).toMatchObject({ latest: null, history: [], confidenceTrend: 'n/a', staleness: 'none' })
  })
  it('keeps unsuccessful attempts in history without refreshing or changing the thesis', () => {
    const attempts = [
      { runId: 'c', status: 'cancelled', rating: null, confidence: null, finishedAt: '2026-06-27T00:00:00Z' },
      { runId: 'b', status: 'failed', rating: null, confidence: 90, finishedAt: '2026-06-26T00:00:00Z' },
    ]
    const complete = { runId: 'a', status: 'complete', rating: 'BUY', confidence: 60, finishedAt: '2026-05-01T00:00:00Z' }
    expect(summarizeThesis('NVDA', attempts, now)).toEqual({
      symbol: 'NVDA', history: attempts, latest: null, confidenceTrend: 'n/a', staleness: 'none',
    })
    const history = [...attempts, complete]
    expect(summarizeThesis('NVDA', history, now)).toEqual({
      symbol: 'NVDA', history, latest: complete, confidenceTrend: 'n/a', staleness: 'stale',
    })
  })
  it('marks fresh and rising confidence', () => {
    const runs = [
      { status: 'complete', runId: 'b', rating: 'BUY', confidence: 80, finishedAt: '2026-06-27T00:00:00Z' },
      { status: 'complete', runId: 'a', rating: 'BUY', confidence: 60, finishedAt: '2026-06-20T00:00:00Z' },
    ] // newest first
    const s = summarizeThesis('NVDA', runs, now)
    expect(s.latest?.runId).toBe('b')
    expect(s.confidenceTrend).toBe('up')
    expect(s.staleness).toBe('fresh')
    expect(s).not.toHaveProperty('realizedAlpha')
  })
  it('marks stale when the latest run is older than 21 days', () => {
    const runs = [{ status: 'complete', runId: 'a', rating: 'HOLD', confidence: 50, finishedAt: '2026-05-01T00:00:00Z' }]
    expect(summarizeThesis('NVDA', runs, now).staleness).toBe('stale')
  })
  it('flat when confidence is unchanged, n/a when <2 have confidence', () => {
    expect(summarizeThesis('X', [{ status: 'complete', runId: 'a', rating: 'BUY', confidence: 70, finishedAt: '2026-06-27T00:00:00Z' }], now).confidenceTrend).toBe('n/a')
    const flat = [
      { status: 'complete', runId: 'b', rating: 'BUY', confidence: 70, finishedAt: '2026-06-27T00:00:00Z' },
      { status: 'complete', runId: 'a', rating: 'BUY', confidence: 70, finishedAt: '2026-06-20T00:00:00Z' },
    ]
    expect(summarizeThesis('X', flat, now).confidenceTrend).toBe('flat')
  })
})
