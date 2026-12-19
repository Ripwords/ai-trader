import { describe, expect, it } from 'vitest'
import { callPriceLine, gradeLine, parseBriefsTab, proposalLine, statusNote, verdictNote } from '../../app/utils/briefs-view'
import { timezoneOptions } from '../../app/utils/settings-view'

const tally = { total: 0, right: 0, wrong: 0, flat: 0, ratePct: null }
const card = { ...tally, byAction: {}, ungraded: 0, waiting: 0, nextVerdictAt: null, worth: [] }
const now = new Date('2026-12-19T00:00:00Z')

it('parses the tab', () => {
  expect(parseBriefsTab('scorecard')).toBe('scorecard')
  expect(parseBriefsTab('x')).toBe('briefs')
})

describe('statusNote', () => {
  it('tells every unfinished state apart and keeps the reason', () => {
    expect(statusNote({ status: 'pending', error: null })).toMatch(/Waiting to start/)
    expect(statusNote({ status: 'pending', error: 'timed out' })).toMatch(/first try failed \(timed out\)/)
    expect(statusNote({ status: 'running', error: null })).toMatch(/Being written/)
    expect(statusNote({ status: 'failed', error: 'no agent' })).toBe('Failed: no agent')
    expect(statusNote({ status: 'failed', error: null })).toMatch(/stopped twice/)
    expect(statusNote({ status: 'skipped', error: 'The HK market was closed.' })).toBe('Not written: The HK market was closed.')
    expect(statusNote({ status: 'skipped', error: null })).toMatch(/could not start in time/)
    expect(statusNote({ status: 'complete', error: null })).toBeNull()
  })
})

describe('callPriceLine', () => {
  const call = { priceAtCall: 178.2, currency: 'USD', standingSince: null }
  it('gives the price, when a standing call was made, or that none was recorded', () => {
    expect(callPriceLine(call, 'UTC')).toBe('USD 178.20 at the call')
    expect(callPriceLine({ ...call, standingSince: '2026-11-03T08:00:00Z' }, 'UTC')).toBe('USD 178.20 at the call on 3 Nov 2026, which still stands')
    expect(callPriceLine({ ...call, priceAtCall: null }, 'UTC')).toBe('No price was recorded at the call')
  })
})

describe('proposalLine', () => {
  it('says where the order is, and shows the reason given', () => {
    const p = { side: 'SELL' as const, qty: 10, reason: null }
    expect(proposalLine({ ...p, status: 'pending' })).toBe('An order to sell 10 is waiting for your approval.')
    expect(proposalLine({ ...p, status: 'submitted' })).toBe('You approved an order to sell 10.')
    expect(proposalLine({ ...p, status: 'rejected', reason: 'tax' })).toBe('You rejected an order to sell 10: tax')
    expect(proposalLine({ ...p, status: 'expired' })).toMatch(/expired without an answer/)
    expect(proposalLine({ ...p, status: 'failed' })).toMatch(/failed/)
  })
})

it('marks grades before the last as progress, not a verdict', () => {
  const g = { outcome: 'right' as const, symbolReturnPct: 5, benchmarkReturnPct: -1.25 }
  expect(gradeLine({ ...g, horizon: 20 })).toBe('After 20 sessions: +5.00% against -1.25% for its market. Right so far.')
  expect(gradeLine({ ...g, horizon: 126 })).toBe('After 126 sessions: +5.00% against -1.25% for its market. Verdict: right.')
})

describe('verdictNote', () => {
  it('says there are no calls, or when the first verdict is due', () => {
    expect(verdictNote(card, 'UTC', now)).toMatch(/No calls yet/)
    const note = verdictNote({ ...card, waiting: 4, nextVerdictAt: '2027-06-19T00:00:00Z' }, 'UTC', now)
    expect(note).toContain('No verdicts yet')
    expect(note).toContain('4 calls are waiting')
    expect(note).toContain('around 19 Jun 2027')
  })
  it('counts holds as verdicts and explains the missing rate', () => {
    const note = verdictNote({ ...card, total: 5, byAction: { hold: { ...tally, total: 2 } } }, 'UTC', now)
    expect(note).toContain('7 verdicts so far')
    expect(note).toContain('30 verdicts')
  })
  it('is silent once there is a rate', () => {
    expect(verdictNote({ ...card, total: 40, ratePct: 55 }, 'UTC', now)).toBeNull()
  })
  it('does not promise a date that has passed', () => {
    expect(verdictNote({ ...card, waiting: 1, nextVerdictAt: '2026-12-01T00:00:00Z' }, 'UTC', now)).toContain('due any day')
  })
})

describe('timezoneOptions', () => {
  const list = ['Asia/Calcutta', 'Asia/Tokyo']
  it('offers UTC, the saved zone and any valid zone that is typed', () => {
    expect(timezoneOptions(list, 'Asia/Tokyo', '')).toEqual(['UTC', ...list])
    expect(timezoneOptions(list, 'Asia/Kolkata', '')).toContain('Asia/Kolkata')
    expect(timezoneOptions(list, 'Asia/Tokyo', 'Asia/Kolkata')).toContain('Asia/Kolkata')
    expect(timezoneOptions(list, 'Asia/Tokyo', ' America/Argentina/Ushuaia ')).toContain('America/Argentina/Ushuaia')
  })
  it('adds nothing for an unknown zone, an offset, or one already listed', () => {
    for (const typed of ['Asia/Kol', '+08:00', 'asia/tokyo']) expect(timezoneOptions(list, 'Asia/Tokyo', typed)).toEqual(['UTC', ...list])
  })
})
