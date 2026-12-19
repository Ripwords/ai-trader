import { expect, it } from 'vitest'
import type { BriefDraft, CallAction, CallResearch } from '../../types/briefs'
import { backedAction, filterDraft, freshResearch, nextChecks, planChecks, publicationWindow, type Check } from '../../server/lib/briefs/support'
import { briefCall, briefContent, briefFigures, briefSource } from './support/brief-fixtures'

const now = new Date('2026-12-18T23:30Z')
const research: CallResearch = { runId: 'r', rating: 'buy', ownerVerdict: 'add', finishedAt: now.toISOString() }

it('accepts exactly seven days and rejects stale, future, invalid and late decisions', () => {
  const at = (ms: number) => ({ ...research, finishedAt: new Date(+now + ms).toISOString() })
  expect(freshResearch(at(-604800000), now, now)).toBe(true)
  for (const r of [at(1), at(-604800001), { ...research, finishedAt: '' }]) expect(freshResearch(r, now, now)).toBe(false)
  expect(freshResearch(research, now, new Date(+now - 1))).toBe(false)
})

it('requires agreement from both the effective rating and the owner verdict', () => {
  for (const rating of ['strong-buy', 'buy', 'hold', 'reduce', 'sell']) {
    for (const ownerVerdict of ['add', 'trim', 'hold', 'sell', 'do-not-add', null]) {
      const r = { ...research, rating, ownerVerdict }
      const buy = ['strong-buy', 'buy'].includes(rating) && ownerVerdict === 'add'
      const trim = ['reduce', 'sell'].includes(rating) && (ownerVerdict === 'trim' || ownerVerdict === 'sell')
      const sell = rating === 'sell' && ownerVerdict === 'sell'
      for (const action of ['buy', 'add'] as const) expect(backedAction(action, r, null)).toBe(buy ? action : null)
      expect(backedAction('trim', r, 1)).toBe(trim ? 'trim' : null)
      expect(backedAction('sell', r, 1)).toBe(sell ? 'sell' : trim ? 'trim' : null)
      expect(backedAction('sell', r, null)).toBe(sell ? 'sell' : null)
    }
  }
})

const intro = { headline: 'Portfolio today', summary: 'Three holdings.' }
const idea = { symbol: 'US.NEW', name: 'Newcomer Inc', watched: false }
function draft(action: CallAction, confidence = 80) {
  const calls = [
    briefCall('US.AAA', action, { confidence, reason: 'Sell everything', sourceIds: ['s2'] }),
    briefCall('US.BBB', 'hold'), briefCall('US.CCC', 'no_view'),
    briefCall(idea.symbol, 'buy', { sourceIds: ['s3'] }),
  ]
  return {
    intro,
    content: briefContent({
      headline: 'Sell AAA', summary: 'Buy Newcomer', calls, figures: briefFigures(),
      ideas: { screened: 3, shown: [idea] }, watch: ['Buy NEW', 'Sell AAA', 'Earnings tomorrow'],
    }),
    sources: ['s1', 's2', 's3', 'unused'].map(id => briefSource(id)),
    calls: calls.map(c => ({
      ...c, priceAtCall: 10, benchmarkSymbol: 'SPY', benchmarkAtCall: 20, currency: 'USD', qty: c.action === 'sell' ? 4 : null,
    })),
  } satisfies BriefDraft & { intro: typeof intro }
}

it('drops weak advice even with backing and removes rejected ideas, prose and citations', () => {
  const filtered = filterDraft(draft('add', 50), new Map([['US.AAA', research]]))
  expect(filtered.content).toMatchObject({ ...intro, ideas: { screened: 3, shown: [] }, research: {}, watch: ['Earnings tomorrow'] })
  expect(filtered.content.calls.map(c => c.action)).toEqual(['no_view', 'hold', 'no_view'])
  expect(filtered.content.calls[0]?.reason).toMatch(/not sure enough/i)
  expect(filtered.calls.map(c => c.action)).toEqual(['hold'])
  expect(filtered.sources.map(s => s.id)).toEqual(['s1'])
  expect(JSON.stringify(filtered)).not.toMatch(/NEW|Newcomer|Sell/)
})

it('records only the supported trim, clears the full-sale size and pins every surviving recommendation', () => {
  const trim = { ...research, rating: 'reduce', ownerVerdict: 'trim' }
  const filtered = filterDraft(draft('sell'), new Map([['US.AAA', trim], [idea.symbol, research]]))
  expect(filtered.content.research).toEqual({ 'US.AAA': trim, 'US.NEW': research })
  expect(filtered.content.ideas?.shown).toEqual([idea])
  expect(filtered.content.calls[0]?.action).toBe('trim')
  expect(filtered.calls[0]).toMatchObject({ action: 'trim', qty: null, reason: filtered.content.calls[0]?.reason })
  expect(filtered.sources.map(s => s.id)).toEqual(['s1', 's2', 's3'])
  expect(JSON.stringify(filtered)).not.toMatch(/Sell/)
})

it('reserves a morning place for an idea, spending in confidence order within the available places', () => {
  const content = draft('sell').content
  content.calls.push(briefCall('US.DDD', 'add', { confidence: 88 }), briefCall('US.EEE', 'trim', { confidence: 71 }))
  const symbols = content.calls.map(c => c.symbol)
  expect(nextChecks(content, symbols, 3)).toEqual(['US.DDD', 'US.AAA', 'US.NEW'])
  expect(nextChecks(content, symbols, 1)).toEqual(['US.NEW'])
  expect(nextChecks(content, symbols, 0)).toEqual([])
})

it('anchors manual and event deadlines to the request, and scheduled delivery to the chosen time', () => {
  const window = (slotKey: string, kind: 'morning' | 'event' | 'midday') => publicationWindow({ slotKey, kind, dueAt: now })
  const early = new Date(+now - 40 * 60_000)
  expect(publicationWindow({ slotKey: 'morning:ALL:date', kind: 'morning', dueAt: now }, early)).toEqual({ publishAt: now, publishBy: now })
  expect(window('morning:ALL:date', 'morning')).toEqual({ publishAt: now, publishBy: new Date(+now + 25 * 60_000) })
  expect(window('morning:NOW:date', 'morning')).toEqual({ publishAt: now, publishBy: new Date(+now + 2700000) })
  expect(window('event:X', 'event')).toEqual({ publishAt: now, publishBy: new Date(+now + 1200000) })
  expect(window('midday:US', 'midday')).toEqual({ publishAt: now, publishBy: now })
})

it('shares running debates, never retries a lost start and settles late or over-budget calls', () => {
  const content = draft('sell').content
  const check = { symbol: 'US.AAA', runId: null, started: false, error: null, status: null }
  const until = new Date(+now + 10000)
  const plan = (over: Partial<Check>, places = 1, deadline = until) =>
    planChecks(content, [{ ...check, ...over }], new Map(), { symbol: 'US.AAA', id: 'running' }, places, now, deadline)
  expect(plan({}, 0)).toMatchObject({ waiting: true, updates: [{ runId: 'running' }] })
  expect(plan({ started: true })).toMatchObject({ waiting: false, updates: [{ error: expect.any(String) }] })
  expect(plan({ runId: 'failed', status: 'failed' })).toMatchObject({ waiting: false })
  expect(plan({}, 1, now)).toMatchObject({ waiting: false })
  const idle = (places: number, minutes = 9) => planChecks(content, [check], new Map(), null, places, now, new Date(+now + minutes * 60_000))
  expect(idle(1, 7)).toMatchObject({ waiting: false, next: undefined })
  expect(idle(0)).toMatchObject({ waiting: false })
  expect(idle(1)).toMatchObject({ waiting: true, next: 'US.AAA' })
})

it('omits a failed buy even if the analyst supplied no idea metadata', () => {
  const made = draft('add')
  delete made.content.ideas
  const result = filterDraft(made, new Map())
  expect(result.content.calls.map(c => c.symbol)).not.toContain('US.NEW')
})

it('redacts advice on a short ticker and keeps unrelated news and its sources', () => {
  const made = draft('sell')
  made.content.calls[0]!.symbol = 'US.X'
  made.content.headline = 'Sell X.'
  made.content.summary = 'Demand softened.'
  made.content.watch = ['Trim X.', 'Earnings tomorrow']
  const result = filterDraft(made, new Map())
  expect(result.content.headline).toBe(intro.headline)
  expect(result.content.watch).toEqual(['Earnings tomorrow'])
  expect(result.content.developments).toEqual(made.content.developments)
})

it('does not discard factual coverage of a holding when its advice is dropped', () => {
  const made = draft('sell')
  made.content.headline = 'AAA falls as regulators let rivals sell chips abroad'
  made.content.summary = 'AAA lost a tenth of its value.'
  made.content.developments[0]!.title = 'Newcomer to buy a rival and add two plants'
  made.content.watch = ['AAA reports on Tuesday']
  const { content } = filterDraft(made, new Map())
  expect(content).toMatchObject({ headline: made.content.headline, summary: made.content.summary, watch: made.content.watch })
  expect(content.developments).toEqual(made.content.developments)
})

it('uses a decision that finished while a session brief was being written', () => {
  const dueAt = new Date(+now - 60_000)
  const window = publicationWindow({ slotKey: 'midday:US', kind: 'midday', dueAt }, now)
  expect(freshResearch(research, now, window.publishBy)).toBe(true)
})

it('does not carry a rejected idea into the reason for another order or its invalidation', () => {
  const made = draft('add')
  made.content.calls[0]!.reason = 'Add AAA and buy NEW.'
  made.content.calls[0]!.invalidation = 'Buy NEW if AAA misses.'
  made.content.gaps = ['Buy Newcomer instead.', 'Prices were delayed.']
  const published = filterDraft(made, new Map([['US.AAA', research]]))
  expect(published.content.calls[0]?.action).toBe('add')
  expect(published.calls[0]?.reason).toBe(published.content.calls[0]?.reason)
  expect(published.calls[0]?.invalidation).toBe(published.content.calls[0]?.invalidation)
  expect(published.content.gaps).toEqual(['Prices were delayed.'])
  expect(JSON.stringify(published)).not.toMatch(/NEW|Newcomer/)
})

const holdingStep = { symbol: 'US.AAA', text: 'Revisit AAA at 20 times earnings.', sourceIds: ['s2'] }
const portfolioStep = { symbol: null, text: 'Keep this month’s contribution for Bonds until they reach 5%.', sourceIds: ['s3'] }

function withOptions(confidence = 80) {
  const made = draft('add', confidence)
  return { ...made, content: { ...made.content, options: [holdingStep, { ...portfolioStep }] } }
}

it('skips rejected listings and trade advice about them under another symbol or none', () => {
  const made = withOptions()
  const denied = { ...research, rating: 'hold' }
  const decisions = new Map([['US.AAA', denied], [idea.symbol, denied]])
  for (const symbol of [null, 'US.BBB']) {
    const advice = { symbol, text: 'Use this month’s contribution to buy Newcomer below 15 times earnings.', sourceIds: ['s2'] }
    const result = filterDraft({ ...made, content: { ...made.content, options: [holdingStep, advice, portfolioStep] } }, decisions)
    expect(result.content.general).toEqual(portfolioStep)
    expect(result.content).not.toHaveProperty('options')
    expect(result.sources.map(s => s.id)).toEqual(['s1', 's3'])
    expect(result.calls.map(c => c.action)).toEqual(['hold'])
  }
})

it('marks a step on a call the agents could not check and keeps only its citations', () => {
  const result = filterDraft(withOptions(), new Map())
  expect(result.content.general).toEqual({ ...holdingStep, unchecked: true })
  expect(result.sources.map(s => s.id)).toEqual(['s1', 's2'])
  expect(result.content.research).toEqual({})
  expect(result.calls.map(c => c.action)).toEqual(['hold'])
})

it('allows a step at 50% without treating it as a missed debate', () => {
  expect(filterDraft(withOptions(50), new Map()).content.general).toEqual(holdingStep)
})

it('publishes no options or general view if even one new idea survives', () => {
  const result = filterDraft(withOptions(), new Map([[idea.symbol, research]]))
  expect(result.content).not.toHaveProperty('general')
  expect(result.content).not.toHaveProperty('options')
  expect(result.sources.map(s => s.id)).toEqual(['s1', 's3'])
})

it.each([
  'Consider buying AAA below 20 times earnings.',
  'Put MYR 2,000 into AAA once earnings recover.',
  'Top up AAA after its next report.',
  'AAA should be sold after the filing.',
])('blocks advice about a rejected trade in a portfolio option: %s', (text) => {
  const made = withOptions()
  made.content.options[1]!.text = text
  const result = filterDraft(made, new Map([['US.AAA', { ...research, rating: 'hold' }]]))
  expect(result.content.general).toBeUndefined()
})

it('allows a separate trigger about a rejected company without trading it', () => {
  const made = withOptions()
  made.content.options[1]!.text = 'Add to bonds until they reach 5%. Revisit AAA after earnings.'
  const result = filterDraft(made, new Map([['US.AAA', { ...research, rating: 'hold' }]]))
  expect(result.content.general).toEqual(made.content.options[1])
})
