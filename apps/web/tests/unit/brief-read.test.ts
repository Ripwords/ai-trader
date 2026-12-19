import { describe, expect, it, vi } from 'vitest'
import { briefContent, briefFigures } from './support/brief-fixtures'
import { getBriefDetail, recordedCall, worthByCurrency } from '../../server/lib/briefs/read'

const at = (d: string) => new Date(`2026-12-${d}T08:00:00Z`)
const row = (briefId: string, action: 'hold' | 'sell', createdAt: Date, supersededAt: Date | null = null) =>
  ({ briefId, symbol: 'US.A', action, createdAt, supersededAt })

const limit = vi.hoisted(() => vi.fn())
vi.mock('../../db/client', () => ({
  getDb: () => ({ select: () => ({ from: () => ({ where: () => ({ limit }) }) }) }),
}))

it('keeps the figures in the page content when separating the calls', async () => {
  const figures = briefFigures()
  limit.mockResolvedValueOnce([{ id: 'b1', dueAt: at('10'), trigger: null, content: briefContent({ calls: [], figures }) }])
  const detail = await getBriefDetail('b1')
  expect(detail?.content?.figures).toEqual(figures)
  expect(detail?.content).not.toHaveProperty('calls')
})

describe('recordedCall', () => {
  const brief = { id: 'b2', finishedAt: at('10') }
  it('prefers the row this brief recorded', () => {
    const own = row('b2', 'sell', at('10'))
    expect(recordedCall({ symbol: 'US.A', action: 'sell' }, brief, [row('b1', 'sell', at('01'), at('05')), own])).toBe(own)
  })
  it('falls back to the standing call an earlier brief made', () => {
    const standing = row('b1', 'hold', at('01'))
    expect(recordedCall({ symbol: 'US.A', action: 'hold' }, brief, [standing])).toBe(standing)
    const endedLater = row('b1', 'hold', at('01'), at('15'))
    expect(recordedCall({ symbol: 'US.A', action: 'hold' }, brief, [endedLater])).toBe(endedLater)
  })
  it('never borrows a call that had ended, came later, or says something else', () => {
    expect(recordedCall({ symbol: 'US.A', action: 'hold' }, brief, [
      row('b1', 'hold', at('01'), at('05')), row('b3', 'hold', at('12')), row('b1', 'sell', at('01')),
    ])).toBeNull()
  })
})

describe('worthByCurrency', () => {
  it('adds within a currency, never across, and leaves holds out', () => {
    const call = (action: 'buy' | 'sell' | 'hold', currency: string, value: number) => ({ callId: 'c', symbol: 'US.A', action, currency, value })
    expect(worthByCurrency([call('buy', 'USD', 10), call('sell', 'HKD', -4), call('sell', 'USD', -3), call('hold', 'SGD', 0)])).toEqual([
      { currency: 'HKD', value: -4, calls: 1 }, { currency: 'USD', value: 7, calls: 2 },
    ])
  })
})

it('shows progress without the draft or trigger symbol while checking', async () => {
  limit.mockResolvedValueOnce([{
    id: 'b2', status: 'checking', dueAt: at('10'), trigger: { symbol: 'US.AAA', reason: 'US.AAA fell' },
    draft: { content: briefContent() }, content: null, sources: [], checking: { total: 2, done: 1 },
    publishAt: at('10'), publishBy: at('11'),
  }])
  const detail = await getBriefDetail('b2')
  expect(detail).toMatchObject({ status: 'checking', content: null, calls: [], sources: [], checking: { total: 2, done: 1 } })
  expect(detail).toMatchObject({ publishAt: at('10').toISOString(), publishBy: at('11').toISOString() })
  expect(JSON.stringify(detail)).not.toContain('AAA')
})
