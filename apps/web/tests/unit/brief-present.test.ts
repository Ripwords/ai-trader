import { describe, expect, it } from 'vitest'
import { briefTitle, callGroups, DATA_ONLY_GAP, describeTrigger, figureItems, firstSentence, isDataOnly, newestFirst, positionNotes, safeHref } from '../../server/lib/briefs/present'
import type { PositionFacts } from '../../types/briefs'
import { briefCall, briefContent, briefFigures } from './support/brief-fixtures'

describe('briefTitle', () => {
  it('names each kind', () => {
    expect(briefTitle('morning', null)).toBe('Morning brief')
    expect(briefTitle('market_open', 'US')).toBe('US open')
    expect(briefTitle('midday', 'SG')).toBe('SG midday')
    expect(briefTitle('market_close', 'HK')).toBe('HK close')
    expect(briefTitle('event', 'US')).toBe('Event brief')
  })
})

describe('callGroups', () => {
  it('separates decisions, holds and no view without losing one', () => {
    const calls = (['hold', 'sell', 'no_view', 'buy', 'trim', 'add'] as const).map(a => briefCall(`US.${a}`, a))
    const g = callGroups(calls)
    expect(g.decisions.map(c => c.action)).toEqual(['sell', 'buy', 'trim', 'add'])
    expect(g.holds.map(c => c.action)).toEqual(['hold'])
    expect(g.noView.map(c => c.action)).toEqual(['no_view'])
  })
})

describe('isDataOnly', () => {
  it('reads the analyst\'s own gap, so a quiet brief is not mistaken for one', () => {
    expect(isDataOnly(briefContent({ gaps: ['x', DATA_ONLY_GAP] }))).toBe(true)
    expect(isDataOnly(briefContent({ developments: [], calls: [briefCall('US.A', 'no_view')] }))).toBe(false)
  })
})

describe('safeHref', () => {
  it('allows web links only', () => {
    expect(safeHref('https://a.example/x')).toBe('https://a.example/x')
    expect(safeHref('http://a.example/')).toBe('http://a.example/')
    expect(safeHref('javascript:alert(1)')).toBeNull()
    expect(safeHref('data:text/html,x')).toBeNull()
    expect(safeHref('not a url')).toBeNull()
  })
})

describe('describeTrigger', () => {
  it('shows the reason stored with the trigger, and nothing when there is none', () => {
    expect(describeTrigger({ type: 'move', symbol: 'US.A', movePct: 6.5, reason: 'A is up 6.5% today.' })).toBe('A is up 6.5% today.')
    expect(describeTrigger({ type: 'move', symbol: 'US.A', movePct: 6.5, impactPct: 0.4 })).toBeNull()
    expect(describeTrigger({ reason: 3 })).toBeNull()
    expect(describeTrigger(null)).toBeNull()
  })
})

describe('figureItems', () => {
  it('gives the day, then the movers', () => {
    expect(figureItems(briefFigures())).toEqual([
      { label: 'Investments', value: '-0.84% (-USD 1,234)', direction: -1 },
      { label: 'US.AAA', value: '-5.20%', direction: -1 },
      { label: 'US.BBB', value: '+1.05%', direction: 1 },
    ])
  })
  it('leaves out whatever is unknown, and gives nothing when all of it is', () => {
    const day = { changePct: null, change: null, currency: 'USD' }
    expect(figureItems(undefined)).toEqual([])
    expect(figureItems(briefFigures({ day: null, movers: [] }))).toEqual([])
    expect(figureItems(briefFigures({ day, movers: [] }))).toEqual([])
    expect(figureItems(briefFigures({ day: { ...day, changePct: 0.5 }, movers: [] }))[0]!.value).toBe('+0.50%')
    expect(figureItems(briefFigures({ day: { ...day, change: 20 }, movers: [] }))[0]!.value).toBe('+USD 20')
  })
  it('gives no sign to a change that rounds to nothing', () => {
    expect(figureItems(briefFigures({ day: { changePct: -0.001, change: -0.2, currency: 'USD' }, movers: [] })))
      .toEqual([{ label: 'Investments', value: '0.00% (USD 0)', direction: 0 }])
  })
})

describe('positionNotes', () => {
  const facts: PositionFacts = { held: 4, trimShares: 1, lastSale: null, salesRead: true }
  const notes = (action: Parameters<typeof briefCall>[1], over: Partial<PositionFacts> = {}) =>
    positionNotes({ symbol: 'US.AAA', action }, briefFigures({ positions: { 'US.AAA': { ...facts, ...over } } }))

  it('says what a trim or sell does in shares', () => {
    expect(notes('trim')).toEqual(['sell 1 of 4 shares'])
    expect(notes('sell')).toEqual(['closes the position of 4 shares'])
    expect(notes('sell', { held: 1 })).toEqual(['closes the position of 1 share'])
    expect(notes('trim', { held: 2, trimShares: 2 })).toEqual(['sell 2 of 2 shares, closes the position'])
    expect(notes('trim', { held: 1, trimShares: null })).toEqual(['a third of 1 share is less than one lot'])
  })
  it('invents nothing for a buy, an unheld symbol or an old brief', () => {
    expect(notes('buy')).toEqual([])
    expect(notes('add')).toEqual([])
    expect(notes('sell', { held: 0 })).toEqual([])
    expect(positionNotes({ symbol: 'US.ZZZ', action: 'sell' }, briefFigures())).toEqual([])
    expect(positionNotes({ symbol: 'toString', action: 'sell' }, briefFigures())).toEqual([])
    expect(positionNotes({ symbol: 'US.AAA', action: 'trim' }, undefined)).toEqual([])
  })
  it('shows a recent sale, whatever the call', () => {
    const lastSale = { date: '2026-12-14', shares: 1 }
    expect(notes('trim', { lastSale })).toEqual(['sell 1 of 4 shares', 'you sold 1 on 14 Dec'])
    expect(notes('add', { lastSale })).toEqual(['you sold 1 on 14 Dec'])
  })
})

it('newestFirst puts what was already reported last and keeps the order otherwise', () => {
  const items = [{ id: 1, isNew: false }, { id: 2, isNew: true }, { id: 3, isNew: false }, { id: 4, isNew: true }]
  expect(newestFirst(items).map(i => i.id)).toEqual([2, 4, 1, 3])
})

describe('firstSentence', () => {
  it.each([
    ['Stocks fell 1.2% on the day. Two holdings led.', 'Stocks fell 1.2% on the day.'],
    ['One sentence only', 'One sentence only'],
    ['The U.S. Treasury sold bonds. Yields rose.', 'The U.S. Treasury sold bonds.'],
    ['Apple Inc. Shares fell. More.', 'Apple Inc. Shares fell.'],
    ['Is it over? Not yet.', 'Is it over?'],
    ['It rose vs. peers. Then fell.', 'It rose vs. peers.'],
  ])('reads %s', (text, first) => expect(firstSentence(text)).toBe(first))
})
