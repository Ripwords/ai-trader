import { describe, expect, it } from 'vitest'
import { briefTitle, callGroups, DATA_ONLY_GAP, describeTrigger, isDataOnly, safeHref } from '../../server/lib/briefs/present'
import { briefCall, briefContent } from './support/brief-fixtures'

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
