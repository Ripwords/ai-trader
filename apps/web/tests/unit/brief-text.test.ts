import { describe, expect, it } from 'vitest'
import { gather, type GatherSources } from '../../server/lib/briefs/gather'
import { unsupportedFigures, wrongPrice } from '../../server/lib/briefs/prices'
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

describe('wrongPrice on other ways to state a price', () => {
  const d = { quotes: new Map([['US.NVDA', { price: 100, previousClose: 100, currency: 'USD', changePct: 0 }]]), names: new Map([['US.NVDA', 'NVIDIA Corporation']]) }
  it.each([
    'NVDA fell to $300.', 'Nvidia shares have climbed to $300 on strong orders.', 'NVDA is priced at $300.',
    'NVDA, at $300, looks cheap.', 'At $300, Nvidia looks expensive.', 'Demand is firm. At $300, NVDA shares are dear.',
  ])('objects to "%s"', text => expect(wrongPrice(text, 'US.NVDA', d)).toMatch(/price/))
  it.each([
    'NVDA fell to $101.', 'At $99, Nvidia looks fair.', 'Nvidia\'s target rose to $300.', 'NVDA earnings rose to $3 a share.',
    'NVDA fell to $60 in April.', 'NVDA fell to $60 before recovering.', 'NVDA dropped to $12 in 2022.', 'NVDA rose to $300 billion of sales.',
    'NVDA is priced at $300 a month for the service.', 'At $300, the analyst target for NVDA is high.', 'At $300, AMD looks dearer than NVDA.',
    'At $80, NVDA becomes attractive.', 'NVDA would fall to $60.', 'NVDA fell to $4 trillion.', 'NVDA fell from $140 to $60.', 'NVDA trades at 12 times earnings.',
  ])('leaves "%s" alone', text => expect(wrongPrice(text, 'US.NVDA', d)).toBeNull())
})

describe('unsupportedFigures', () => {
  const evidence = [
    'Price to earnings: 27.0 trailing, 23.4 forward. Latest quarter against a year ago: revenue +12.6%, earnings -26.2%. Quality: operating margin 28.0%, debt is 40% of equity.',
    'Guidance was raised from $60 billion to $66 billion. Sales doubled in China.',
    '{"yield":0.0381}',
  ]
  it.each([
    'Revenue rose 12.6% and earnings fell 26.2%.', 'Revenue rose 13% on a 28% margin.', 'Revenue grew almost 14%.', 'At 23.4 times forward earnings it is fair.',
    'An earnings yield of 4.3% is thin.', 'Guidance rose 10%.', 'Sales in China grew 100%.', 'It yields 3.8%.', 'Debt is only 40 percent of equity.',
    'It cut guidance 3 times.', 'Hold unless margin falls 77%.', 'Sales doubled.',
  ])('accepts "%s"', text => expect(unsupportedFigures(text, evidence)).toEqual([]))
  it.each([
    ['Revenue rose 47.3%.', ['47.3%']],
    ['Revenue rose 12.6% at 9.1 times forward earnings.', ['9.1 times forward earnings']],
    ['A margin of 71 per cent supports it.', ['71 per cent']],
  ])('names what "%s" cannot support', (text, figures) => expect(unsupportedFigures(text, evidence)).toEqual(figures))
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
