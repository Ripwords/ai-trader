import { describe, expect, it } from 'vitest'
import { callPriceLine, detailPollMs, gradeLine, listPollMs, parseBriefsTab, proposalLine, reviewLabel, statusNote, TEXT_LIMITS, verdictNote } from '../../app/utils/briefs-view'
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
  it('counts what the agents are checking', () => {
    const note = (checking?: { total: number, done: number } | null) => statusNote({ status: 'checking', error: null, checking })
    expect(note({ total: 3, done: 1 })).toBe('The agents are checking 3 recommendations, 1 done.')
    expect(note({ total: 1, done: 0 })).toBe('The agents are checking 1 recommendation, 0 done.')
    expect(note({ total: 0, done: 0 })).toBe('Written. It is published at its set time.')
    expect(note(null)).toBe('The agents are checking the recommendations.')
    expect(note()).toBe('The agents are checking the recommendations.')
  })
})

describe('callPriceLine', () => {
  const call = { priceAtCall: 178.2, currency: 'USD', standingSince: null }
  it('gives the price, when a standing call was made, or that none was recorded', () => {
    expect(callPriceLine(call, 'UTC')).toBe('USD 178.20 at the call')
    expect(callPriceLine({ ...call, standingSince: '2026-11-03T08:00:00Z' }, 'UTC')).toBe('USD 178.20 at the call, first made on 3 Nov 2026')
    expect(callPriceLine({ ...call, priceAtCall: null }, 'UTC')).toBe('No price was recorded at the call')
    expect(callPriceLine({ ...call, priceAtCall: null, standingSince: '2026-11-03T08:00:00Z' }, 'UTC')).toBe('No price was recorded at the call, first made on 3 Nov 2026')
  })
  it.each([
    [0.005, 'SGD', 'SGD 0.005'], [0.123, 'HKD', 'HKD 0.123'], [12.34567, 'USD', 'USD 12.3457'], [1234, 'JPY', 'JPY 1,234.00'], [0.5, null, '0.50'],
  ])('keeps the precision of %s %s', (priceAtCall, currency, text) => {
    expect(callPriceLine({ ...call, priceAtCall, currency }, 'UTC')).toBe(`${text} at the call`)
  })
})

describe('proposalLine', () => {
  it('says where the order is, and shows the reason given', () => {
    const p = { side: 'SELL' as const, qty: 10, reason: null, error: null }
    expect(proposalLine({ ...p, status: 'pending' })).toBe('An order to sell 10 is waiting for your approval.')
    expect(proposalLine({ ...p, status: 'submitted' })).toBe('You approved an order to sell 10.')
    expect(proposalLine({ ...p, status: 'rejected', reason: 'tax' })).toBe('You rejected an order to sell 10: tax')
    expect(proposalLine({ ...p, status: 'expired' })).toMatch(/expired without an answer/)
  })
  it('does not call an uncertain order failed, and says where to check', () => {
    const p = { side: 'SELL' as const, qty: 10, reason: null, status: 'failed' as const }
    const error = 'timed out. No order was found, but one may still appear: check Active before retrying.'
    expect(proposalLine({ ...p, error })).toBe(`An order to sell 10 may or may not have been placed. Check Orders → Active before trying again. Details: ${error}`)
    expect(proposalLine({ ...p, error: null })).toBe('An order to sell 10 may or may not have been placed. Check Orders → Active before trying again.')
  })
})

it('names the order behind the review button', () => {
  expect(reviewLabel({ side: 'BUY', qty: 1200 })).toBe('review order to buy 1,200')
})

it('clamps only what is longer than a brief may be today', () => {
  for (const limit of Object.values(TEXT_LIMITS)) expect(limit).toBeLessThan(400)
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
  it('does not say there are no calls when one has no verdict recorded', () => {
    expect(verdictNote({ ...card, ungraded: 1 }, 'UTC', now)).toMatch(/^No verdicts yet/)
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

describe('polling', () => {
  it('is quick for the list while a brief is active, and slow otherwise', () => {
    expect(listPollMs(true)).toBeLessThanOrEqual(15_000)
    expect(listPollMs(false)).toBeGreaterThanOrEqual(60_000)
  })
  const call = { action: 'buy' as const, standingSince: null, proposal: null, ownerResponse: null }
  const finished = { status: 'complete' as const, finishedAt: now.toISOString() }
  it.each(['buy', 'add', 'trim', 'sell'] as const)('waits for a late %s order only during the queue window', action => {
    const brief = { ...finished, calls: [{ ...call, action }] }
    const end = +now + 86_400_000
    expect(detailPollMs(brief, undefined, true, end - 1)).toBeGreaterThan(0)
    expect(detailPollMs(brief, undefined, true, end)).toBeNull()
    expect(detailPollMs(brief, undefined, false, +now)).toBeNull()
    expect(detailPollMs({ ...brief, finishedAt: null }, undefined, true, +now)).toBeNull()
  })
  it('does not restart the window on a repeat or wait for an answered call', () => {
    const calls = [
      { ...call, standingSince: '2026-12-18T00:00:00Z' },
      { ...call, ownerResponse: 'approved' as const },
      { ...call, ownerResponse: 'rejected' as const },
      { ...call, ownerResponse: 'ignored' as const },
      { ...call, action: 'hold' as const },
      { ...call, action: 'no_view' as const },
    ]
    expect(detailPollMs({ ...finished, calls }, undefined, true, +now)).toBeNull()
    expect(detailPollMs({ ...finished, calls: [...calls, call] }, undefined, true, +now)).toBeGreaterThan(0)
  })
  it('follows one brief only while it can change', () => {
    const order = (status: 'pending' | 'submitting' | 'submitted') => ({ ...call, proposal: { status, side: 'BUY' as const, qty: 1, reason: null, error: null } })
    expect(detailPollMs({ status: 'running', finishedAt: null, calls: [] }, undefined)).toBeGreaterThan(0)
    expect(detailPollMs({ status: 'pending', finishedAt: null, calls: [] }, undefined)).toBeGreaterThan(0)
    expect(detailPollMs({ status: 'checking', finishedAt: null, calls: [] }, undefined)).toBe(detailPollMs({ status: 'running', finishedAt: null, calls: [] }, undefined))
    expect(detailPollMs({ ...finished, calls: [order('submitted'), order('pending')] }, undefined)).toBeGreaterThan(0)
    expect(detailPollMs({ ...finished, calls: [order('submitting')] }, undefined)).toBeGreaterThan(0)
    expect(detailPollMs({ ...finished, calls: [order('submitted'), { ...call, action: 'hold' }] }, undefined, true, +now)).toBeNull()
    expect(detailPollMs({ status: 'failed', finishedAt: null, calls: [] }, undefined)).toBeNull()
    expect(detailPollMs({ status: 'running', finishedAt: null, calls: [] }, 404)).toBeNull()
    expect(detailPollMs(undefined, 404)).toBeNull()
    expect(detailPollMs(undefined, 500)).toBeGreaterThan(0)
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
