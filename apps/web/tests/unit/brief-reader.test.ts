// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import BriefList from '../../app/components/briefs/BriefList.vue'
import BriefReader from '../../app/components/briefs/BriefReader.vue'
import BriefScorecard from '../../app/components/briefs/BriefScorecard.vue'
import { DATA_ONLY_GAP } from '../../server/lib/briefs/present'
import type { BriefCallView, BriefDetail, BriefListItem, ScorecardView } from '../../server/lib/briefs/read'
import { briefCall, briefContent, briefFigures, briefIdeas, briefSource, callResearch, weekendContent } from './support/brief-fixtures'

const ID = '3f2a9c10-aaaa-4bbb-8ccc-1234567890ab'
const stubs = {
  UButton: { props: ['to', 'label'], template: '<a :href="to">{{ label }}</a>' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}
const call = (symbol: string, action: BriefCallView['action'], over: Partial<BriefCallView> = {}): BriefCallView =>
  ({ ...briefCall(symbol, action), priceAtCall: 100, currency: 'USD', standingSince: null, ownerResponse: null, grades: [], proposal: null, ...over })

function read(over: Partial<BriefDetail> & { checking?: { total: number, done: number } } = {}) {
  const brief: BriefDetail & { timezone: string, checking?: { total: number, done: number } } = {
    id: ID, kind: 'morning', market: null, localDate: '2026-12-19', status: 'complete', trigger: null, error: null,
    dueAt: '2026-12-18T23:30:00.000Z', startedAt: '2026-12-18T23:30:00.000Z', finishedAt: '2026-12-18T23:34:00.000Z',
    content: briefContent(), sources: [briefSource('s1')], timezone: 'Asia/Kuala_Lumpur',
    calls: [call('US.AAA', 'trim', { proposal: { status: 'pending', side: 'SELL', qty: 10, reason: null, error: null } }), call('US.BBB', 'hold'), call('US.CCC', 'no_view')],
    ...over,
  }
  return mount(BriefReader, { props: { brief }, global: { stubs } })
}

describe('BriefReader', () => {
  const fold = (w: ReturnType<typeof read>, label: string) => w.findAll('details').find(d => d.get('summary').text() === label)!
  /** What is read without opening anything. */
  const atAGlance = (w: ReturnType<typeof read>) => {
    const root = w.element.cloneNode(true) as Element
    root.querySelectorAll('details:not([open])').forEach(d => d.replaceChildren(...d.querySelectorAll(':scope > summary')))
    return root.textContent!
  }

  it('reads headline, summary, figures, what happened, to decide, holds, no view, watch, then gaps', () => {
    const text = atAGlance(read({ content: briefContent({ figures: briefFigures(), gaps: ['Filings were unavailable.'] }) }))
    const order = [
      'Chip export rules tighten', 'Two holdings are exposed.', 'Investments', 'New export licence rule', 'Trim', 'reason for US.AAA',
      '1 hold, no change', '1 holding with no view', '1 thing to watch', '1 thing not to rely on',
    ]
    const at = order.map(t => text.indexOf(t))
    expect(at).not.toContain(-1)
    expect(at).toEqual([...at].sort((a, b) => a - b))
  })

  it('keeps everything else one tap away', () => {
    const w = read({ content: briefContent({ gaps: ['Filings were unavailable.'] }) })
    const glance = atAGlance(w)
    for (const t of ['The rule was expected.', 'story s1', 'Wrong if', '60%', 'reason for US.BBB', 'reason for US.CCC', 'reports on Tuesday', 'Filings were unavailable.', 'Confirmed', 'USD 100.00']) {
      expect(glance).not.toContain(t)
    }
    expect(fold(w, 'why, and sources').text()).toContain('The rule was expected.')
    expect(fold(w, 'why, and sources').text()).toContain('Example News · Sat, 19 Dec 2026, 05:30')
    for (const t of ['confidence 60%', 'Wrong if: limit for US.AAA', 'USD 100.00 at the call']) expect(fold(w, 'details').text()).toContain(t)
    expect(fold(w, '1 hold, no change').text()).toContain('reason for US.BBB')
    expect(fold(w, '1 hold, no change').text()).toContain('limit for US.BBB')
    expect(fold(w, '1 holding with no view').text()).toContain('reason for US.CCC')
    expect(fold(w, '1 thing to watch').text()).toContain('reports on Tuesday')
    expect(fold(w, '1 thing not to rely on').text()).toContain('Filings were unavailable.')
    expect(w.text()).not.toContain(ID.slice(0, 8))
    expect(w.find('a[href="https://news.example.com/s1"]').attributes('rel')).toContain('noopener')
  })

  it('shows the figures in one row, and none when they are unknown', () => {
    const row = read({ content: briefContent({ figures: briefFigures() }) }).get('[aria-label="figures"]').text()
    for (const t of ['Investments -0.84% (-USD 1,234)', 'US.AAA -5.20%', 'US.BBB +1.05%']) expect(row).toContain(t)
    for (const figures of [undefined, briefFigures({ day: null, movers: [] })]) {
      expect(read({ content: briefContent({ figures }) }).find('[aria-label="figures"]').exists()).toBe(false)
    }
  })

  it('gives a decision its size, a recent sale, its reason and a way to the order', () => {
    const w = read({ content: briefContent({ figures: briefFigures() }) })
    for (const t of ['sell 1 of 4 shares', 'you sold 1 on 14 Dec', 'reason for US.AAA']) expect(atAGlance(w)).toContain(t)
    expect(w.get('a[href="/orders?tab=approvals"]').text()).toBe('review order to sell 10')
  })

  it('links the debate behind a decision, and says nothing when there is none', () => {
    const w = read({ content: briefContent({ research: { 'US.AAA': callResearch({ rating: 'reduce' }) } }) })
    expect(w.get('a[href="/research/US.AAA?run=run-1"]').text()).toBe('Agents agree: reduce, 20 Dec')
    expect(atAGlance(w)).toContain('Agents agree')
    expect(w.text().match(/Agents agree/g)).toHaveLength(1)
    expect(read().text()).not.toContain('Agents agree')
  })

  describe('new ideas', () => {
    const idea = call('US.NEW', 'buy', { proposal: { status: 'pending', side: 'BUY', qty: 2, reason: null, error: null } })
    const ideaContent = () => briefContent({ ideas: briefIdeas(), research: { 'US.NEW': callResearch() } })
    const section = (w: ReturnType<typeof read>, title: string) => w.findAll('section').find(s => s.find('h2').text() === title)

    it('gives an idea its own section after the decisions', () => {
      const w = read({ calls: [call('US.AAA', 'trim'), idea], content: ideaContent() })
      expect(w.findAll('h2').map(h => h.text())).toEqual(['What happened', 'to decide', 'new idea'])
      expect(section(w, 'to decide')!.text()).not.toContain('US.NEW')
      const shown = section(w, 'new idea')!
      for (const t of ['Buy', 'US.NEW', 'Newcomer Inc. · not in your portfolio', 'reason for US.NEW', 'Agents agree: buy, 20 Dec']) expect(shown.text()).toContain(t)
      expect(shown.get('a[href="/orders?tab=approvals"]').text()).toBe('review order to buy 2')
      expect(shown.get('details').attributes('open')).toBeUndefined()
      expect(shown.get('details').text()).toContain('limit for US.NEW')
    })
    it('does not claim there is nothing to decide beside an idea', () => {
      const w = read({ calls: [idea], content: ideaContent() })
      expect(section(w, 'new idea')).toBeDefined()
      expect(section(w, 'to decide')).toBeUndefined()
      expect(w.text()).not.toContain('No call needs a decision')
      expect(w.text()).not.toContain('No new idea')
    })
    it('says when none passed or none could be looked for, and nothing in an old brief', () => {
      const none = (screened: number | null) => read({ content: briefContent({ ideas: briefIdeas({ screened, shown: [] }) }) })
      expect(atAGlance(none(15))).toContain('No new idea passed today.')
      expect(atAGlance(none(null))).toContain('New ideas could not be looked for today.')
      expect(read().text()).not.toMatch(/new idea/i)
    })
  })

  it('shows only how far the agents are while a brief is checked', () => {
    const w = read({ status: 'checking', checking: { total: 3, done: 1 }, content: null, calls: [], sources: [], finishedAt: null })
    expect(w.get('[role="status"]').text()).toBe('The agents are checking 3 recommendations, 1 done.')
    expect(w.find('section').exists()).toBe(false)
  })

  it('says so when some recent trades could not be read', () => {
    const positions = { 'US.AAA': { held: 4, trimShares: 1, lastSale: null, salesRead: false } }
    expect(fold(read({ content: briefContent({ figures: briefFigures({ positions }) }) }), 'details').text()).toContain('Some of your recent trades could not be read.')
  })

  it('keeps an order that may have been placed in plain sight', () => {
    const w = read({ calls: [call('US.AAA', 'trim', { proposal: { status: 'failed', side: 'SELL', qty: 10, reason: null, error: null } })] })
    expect(atAGlance(w)).toContain('may or may not have been placed')
    expect(w.find('a[href="/orders?tab=approvals"]').exists()).toBe(false)
  })

  it('names the evidence only when it is thin, and puts what was already reported last', () => {
    const [first] = briefContent().developments
    const text = atAGlance(read({ content: briefContent({ developments: [
      { ...first!, title: 'Old story', isNew: false }, { ...first!, title: 'Rumoured deal', evidence: 'speculative' },
    ] }) }))
    expect(text).toContain('Speculative')
    expect(text).toContain('already reported')
    expect(text).not.toContain('Confirmed')
    expect(text.indexOf('Rumoured deal')).toBeLessThan(text.indexOf('Old story'))
  })

  it('clamps the long texts of an old brief and reads them in full on request', async () => {
    const long = `${'A long reason. '.repeat(40)}The end.`
    const w = read({ calls: [call('US.AAA', 'trim', { reason: long })] })
    const text = w.findAll('p').find(p => p.text().includes('The end.'))!
    expect(text.classes().join(' ')).toContain('line-clamp')
    const button = w.get('button')
    expect(button.attributes('aria-expanded')).toBe('false')
    await button.trigger('click')
    expect(button.attributes('aria-expanded')).toBe('true')
    expect(text.classes().join(' ')).not.toContain('line-clamp')
    expect(read().find('button').exists()).toBe(false)
  })

  it('does not link a source that is not a web address', () => {
    const w = read({ sources: [briefSource('s1', { url: 'javascript:alert(1)' })] })
    expect(w.html()).not.toContain('javascript:')
    expect(w.text()).toContain('story s1')
  })

  it('says a brief is data only at the top, shows its gaps open, and never claims a quiet day', () => {
    const w = read({
      calls: [call('US.AAA', 'no_view')],
      content: briefContent({ headline: 'Analysis not available', developments: [], watch: [], gaps: ['Filings were unavailable.', DATA_ONLY_GAP] }),
    })
    const glance = atAGlance(w)
    for (const kept of ['Data only.', 'Analysis not available', 'Two holdings are exposed.', 'Filings were unavailable.', '1 source not judged']) expect(glance).toContain(kept)
    expect(glance.indexOf('Data only.')).toBeLessThan(glance.indexOf('Two holdings are exposed.'))
    expect(fold(w, '1 source not judged').text()).toContain('story s1')
    for (const absent of ['No call needs a decision', 'with no view', 'US.AAA']) expect(w.text()).not.toContain(absent)
  })

  it('shows a general view beside the no-idea line and folds its sources', () => {
    const general = { symbol: null, text: 'Keep MYR 2,000 for bonds.', sourceIds: ['s1'] }
    const content = briefContent({ calls: [], developments: [], general, ideas: briefIdeas({ shown: [] }) })
    const w = read({ content, calls: [] })
    const glance = atAGlance(w)
    for (const part of ['general view', general.text, 'Not checked by the agents, so no order is queued.', 'No new idea passed today.']) expect(glance).toContain(part)
    expect(glance).not.toMatch(/No call needs a decision|story s1/)
    expect(fold(w, 'sources').text()).toContain('story s1')
    const plain = read({ content: { ...content, gaps: [DATA_ONLY_GAP] }, calls: [] })
    expect(atAGlance(plain)).toContain(general.text)
    expect(plain.text()).not.toMatch(/nothing here is a view|source not judged/)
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

it('groups weekend stories in reading order and keeps the old layout for unlabelled briefs', () => {
  const w = read({ content: weekendContent() })
  expect(w.get('header').text()).toMatch(/Morning brief.*Last session.*Investments/)
  expect(w.findAll('h2').map(h => h.text()).slice(0, 3)).toEqual(['Malaysia', 'World', 'Your holdings'])
  expect(w.findAll('h3').map(h => h.text()).slice(0, 4)).toEqual(['Flood warning', 'Earlier story', 'Shipping disrupted', 'New export licence rule'])
  expect(read().get('h2').text()).toMatch(/what happened/i)
  const weekday = read({ localDate: '2026-12-18', content: briefContent({ figures: briefFigures() }) })
  expect(weekday.text()).not.toContain('Last session')
})
