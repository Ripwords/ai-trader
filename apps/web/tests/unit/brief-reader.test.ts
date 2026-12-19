// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import BriefList from '../../app/components/briefs/BriefList.vue'
import BriefReader from '../../app/components/briefs/BriefReader.vue'
import BriefScorecard from '../../app/components/briefs/BriefScorecard.vue'
import { DATA_ONLY_GAP } from '../../server/lib/briefs/present'
import type { BriefCallView, BriefDetail, BriefListItem, ScorecardView } from '../../server/lib/briefs/read'
import { briefCall, briefContent, briefSource } from './support/brief-fixtures'

const ID = '3f2a9c10-aaaa-4bbb-8ccc-1234567890ab'
const stubs = {
  UButton: { props: ['to', 'label'], template: '<a :href="to">{{ label }}</a>' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}
const call = (symbol: string, action: BriefCallView['action'], over: Partial<BriefCallView> = {}): BriefCallView =>
  ({ ...briefCall(symbol, action), priceAtCall: 100, currency: 'USD', standingSince: null, ownerResponse: null, grades: [], proposal: null, ...over })

function read(over: Partial<BriefDetail> = {}) {
  const brief: BriefDetail & { timezone: string } = {
    id: ID, kind: 'morning', market: null, localDate: '2026-12-19', status: 'complete', trigger: null, error: null,
    dueAt: '2026-12-18T23:30:00.000Z', startedAt: '2026-12-18T23:30:00.000Z', finishedAt: '2026-12-18T23:34:00.000Z',
    content: briefContent(), sources: [briefSource('s1')], timezone: 'Asia/Kuala_Lumpur',
    calls: [call('US.AAA', 'trim', { proposal: { status: 'pending', side: 'SELL', qty: 10, reason: null, error: null } }), call('US.BBB', 'hold'), call('US.CCC', 'no_view')],
    ...over,
  }
  return mount(BriefReader, { props: { brief }, global: { stubs } })
}

describe('BriefReader', () => {
  it('labels warnings about conflicting figures', () => {
    const warning = 'Palantir’s P/E differs by source.'
    const section = read({ content: briefContent({ gaps: [warning] }) }).findAll('section').find(s => s.text().includes(warning))!
    expect(section.get('h2').text()).toBe('What not to rely on')
  })

  it('reads headline, decisions, developments, holds, watch, gaps, then no view', () => {
    const text = read({ content: briefContent({ gaps: ['Filings were unavailable.'] }) }).text()
    const order = ['Chip export rules tighten', 'Two holdings are exposed.', 'US.AAA', 'New export licence rule', 'US.BBB', 'reports on Tuesday', 'Filings were unavailable.', '1 holding with no view']
    const at = order.map(t => text.indexOf(t))
    expect(at).not.toContain(-1)
    expect(at).toEqual([...at].sort((a, b) => a - b))
  })

  it('gives a decision its reason, invalidation, price and order link', () => {
    const w = read()
    for (const t of ['Trim', 'confidence 60%', 'reason for US.AAA', 'Wrong if: limit for US.AAA', 'USD 100.00 at the call', 'order to sell 10 is waiting']) expect(w.text()).toContain(t)
    expect(w.find('a[href="/orders?tab=approvals"]').exists()).toBe(true)
  })

  it('names the evidence level and shows sources with publisher and time in the owner\'s zone', () => {
    const w = read()
    expect(w.text()).toContain('Confirmed · new')
    expect(w.text()).toContain('Example News · Sat, 19 Dec 2026, 05:30')
    expect(w.find('a[href="https://news.example.com/s1"]').attributes('rel')).toContain('noopener')
  })

  it('does not link a source that is not a web address', () => {
    const w = read({ sources: [briefSource('s1', { url: 'javascript:alert(1)' })] })
    expect(w.html()).not.toContain('javascript:')
    expect(w.text()).toContain('story s1')
  })

  it('folds no view and the detail of a hold, and keeps ids out of sight', () => {
    const w = read()
    const folded = w.findAll('details')
    expect(folded).toHaveLength(2)
    for (const d of folded) expect(d.attributes('open')).toBeUndefined()
    expect(folded[0]!.text()).toContain('limit for US.BBB')
    expect(folded[0]!.text()).not.toContain('reason for US.BBB')
    expect(w.text()).not.toContain(ID.slice(0, 8))
  })

  it('says a brief is data only once, lists what arrived, and never claims a quiet day', () => {
    const w = read({
      calls: [call('US.AAA', 'no_view')],
      content: briefContent({ headline: 'Analysis not available', developments: [], watch: [], gaps: ['Filings were unavailable.', DATA_ONLY_GAP] }),
    })
    for (const kept of ['Analysis not available', 'Two holdings are exposed.', 'story s1', 'Filings were unavailable.']) expect(w.text()).toContain(kept)
    for (const repeat of ['No call needs a decision', 'could not be completed', 'with no view', 'US.AAA']) expect(w.text()).not.toContain(repeat)
    expect(w.find('.brief-notice').exists()).toBe(false)
  })

  it('says no decision is needed on a quiet day', () => {
    expect(read({ calls: [call('US.BBB', 'hold')] }).text()).toContain('No call needs a decision.')
  })

  it.each([
    ['failed', 'the agent timed out', 'Failed: the agent timed out', 'alert'],
    ['skipped', 'The HK market was closed.', 'Not written: The HK market was closed.', 'status'],
    ['running', null, 'Being written now', 'status'],
    ['pending', null, 'Waiting to start', 'status'],
  ] as const)('is honest about a %s brief', (status, error, text, role) => {
    const w = read({ status, error, content: null, calls: [], sources: [], finishedAt: null })
    expect(w.find(`[role="${role}"]`).text()).toContain(text)
    expect(w.find('section').exists()).toBe(false)
  })

  it('explains why an event brief was raised', () => {
    expect(read({ kind: 'event', market: 'US', trigger: 'US.AAA filed 8-K with the SEC.' }).text()).toContain('Why now: US.AAA filed 8-K')
  })
})

it('BriefList shows the headline or the state, and how many calls wait', () => {
  const item: BriefListItem = {
    id: ID, kind: 'market_close', market: 'HK', localDate: '2026-12-18', status: 'complete', dueAt: '', finishedAt: null, error: null, headline: 'Quiet close', decisions: 2,
  }
  const text = mount(BriefList, {
    props: { briefs: [item, { ...item, id: 'x', status: 'failed', headline: null, error: 'timed out', decisions: 0 }], currentId: null }, global: { stubs },
  }).text()
  for (const t of ['HK close · Fri, 18 Dec 2026', 'Quiet close', '2 to decide', 'Failed: timed out']) expect(text).toContain(t)
})

describe('BriefScorecard', () => {
  const tally = (total: number, ratePct: number | null = null) => ({ total, right: total, wrong: 0, flat: 0, ratePct })
  const show = (over: Partial<ScorecardView>) => mount(BriefScorecard, {
    props: { timezone: 'UTC', card: { ...tally(0), byAction: {}, ungraded: 0, waiting: 0, nextVerdictAt: null, worth: [], ...over } },
  }).text()

  it('shows one empty state instead of rows of zeros', () => {
    const text = show({})
    expect(text).toContain('No calls yet')
    expect(text).not.toContain('0 right')
  })
  it('shows counts without a rate when there are few, with holds apart', () => {
    const text = show({ ...tally(3), byAction: { buy: tally(3), hold: tally(2) } })
    expect(text).toContain('3 right · 0 wrong · 0 flat')
    expect(text).toContain('Hold, counted on its own')
    expect(text).not.toMatch(/\d% right/)
  })
  it('shows the rate once there is one, the ungraded count and worth per currency', () => {
    const text = show({ ...tally(40, 62.4), byAction: { buy: tally(40, 62.4) }, ungraded: 2, worth: [{ currency: 'HKD', value: -500, calls: 1 }, { currency: 'USD', value: 1200, calls: 3 }] })
    expect(text).toContain('62% right')
    expect(text).toContain('2 calls are old enough for a verdict but have no verdict recorded, most often because prices were missing.')
    expect(text).toContain('+USD 1,200.00')
    expect(text).toContain('-HKD 500.00')
  })
})
