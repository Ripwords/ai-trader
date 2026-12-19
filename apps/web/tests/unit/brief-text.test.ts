import { describe, expect, it } from 'vitest'
import { gather, type GatherSources } from '../../server/lib/briefs/gather'
import { wrongPrice } from '../../server/lib/briefs/prices'
import { ownerAmounts, refuseToSend } from '../../server/lib/briefs/privacy'
import { mentionsSymbol } from '../../server/lib/briefs/subjects'
import { DEFAULT_PLANNING_SETTINGS } from '../../server/lib/planning'
import { MORNING, NOW, emptyHistory, investments, memoryEvidenceStore, netWorth, position, quietSources } from '../fixtures/briefs'

describe('mentionsSymbol', () => {
  const names = new Map([['US.A', 'Agilent Technologies, Inc.'], ['US.AMD', 'Advanced Micro Devices, Inc.'], ['US.NOW', 'NOW']])
  it.each([
    ['US.A', 'A new product launch for Apple', false],
    ['US.A', 'Shares of $A rose', true],
    ['US.A', 'Agilent (NYSE: A) rose', true],
    ['US.A', 'US.A rose', true],
    ['US.A', 'Agilent raised its outlook', true],
    ['US.MU', 'MU rose in late trading', false],
    ['US.AMD', 'Advanced Micro Devices wins major contract', true],
    ['US.AMD', 'AMD wins major contract', true],
    ['US.BRK.B', 'BRK-B rose', true],
    ['MY.1155', '1155.KL pays a dividend', true],
    ['US.NOW', 'Shares are now cheaper', false],
  ])('%s in "%s" is %s', (symbol, text, named) => {
    expect(mentionsSymbol(text, symbol, names)).toBe(named)
  })
})

describe('wrongPrice', () => {
  const d = { quotes: new Map([['US.NVDA', { price: 100, previousClose: 100, currency: 'USD', changePct: 0 }]]), names: new Map([['US.NVDA', 'NVIDIA Corporation']]) }
  it('objects only where the sentence names the listing beside the price', () => {
    for (const text of ['NVDA last traded at 999 USD.', 'Nvidia shares closed at $150.', 'NVDA\'s share price is $150.']) expect(wrongPrice(text, 'US.NVDA', d), text).toMatch(/price/)
    for (const text of ['Gold was the hedge. It traded at US$2,800 as Nvidia rose 2%.', 'The stock trades at $150.', 'NVDA closed at $101.']) expect(wrongPrice(text, 'US.NVDA', d), text).toBeNull()
  })
  it('leaves a condition about the future alone', () => {
    for (const text of ['Reassess if NVDA trades at $80.', 'Unless NVDA trades at $80, hold.', 'Cheap once NVDA trades at $80.']) expect(wrongPrice(text, 'US.NVDA', d), text).toBeNull()
  })
})

describe('refuseToSend', () => {
  const owned = async (sources: Partial<GatherSources>) =>
    ownerAmounts(await gather(MORNING, { sources: quietSources(sources), evidence: memoryEvidenceStore(), history: emptyHistory(), now: NOW }))

  it('compares with the owner\'s money, not with share counts or public prices', async () => {
    const amounts = await owned({ investments: async () => investments([position('MY.0001', { qty: 1155, last_price: 4321, currency: 'MYR' })]) })
    expect(refuseToSend('dividend 1155', amounts)).toBeNull()
    expect(refuseToSend('level 4321', amounts)).toBeNull()
  })
  it('lets a recognised listing through even when its code equals an amount', async () => {
    const amounts = await owned({ netWorth: async () => netWorth([], { cash_total: 1155 }) })
    for (const query of ['MY.1155', '1155.KL dividend']) expect(refuseToSend(query, amounts), query).toBeNull()
    expect(refuseToSend('cash 1155', amounts)).toMatch(/amount/)
  })
  it('catches a small or year-shaped amount written with its currency', async () => {
    const amounts = await owned({
      investments: async () => investments([position('US.NVDA')], { cash_by_currency: { USD: 500 } }),
      planSettings: async () => ({ ...DEFAULT_PLANNING_SETTINGS, monthly_contribution: 2000 }),
    })
    for (const query of ['invest USD 500', 'invest $500 today', 'a 500 USD stake', 'MYR 2000 a month', 'RM2,000 a month']) expect(refuseToSend(query, amounts), query).toMatch(/amount/)
    for (const query of ['S&P 500 outlook', 'chip sales since 2000', 'Nvidia $40 billion order']) expect(refuseToSend(query, amounts), query).toBeNull()
  })
})
