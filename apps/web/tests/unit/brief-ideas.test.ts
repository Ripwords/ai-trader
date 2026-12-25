import { describeIdea } from '../../server/lib/briefs/valuation'
import { describe, expect, it, vi } from 'vitest'
import { candidateFor, excludedIssuer, readCandidate, screenIdeas } from '../../server/lib/briefs/ideas'
import { gather, type GatherSources } from '../../server/lib/briefs/gather'
import { renderDossier } from '../../server/lib/briefs/analyse'
import { analystTools } from '../../server/llm/analyst-tools'
import { salvageBrief, validateBrief } from '../../server/lib/briefs/validate'
import { content, emptyHistory, idea, ideaQuote, ideaDetails, investments, memoryEvidenceStore, MORNING, netWorth, NOW, position, quietSources, tracked } from '../fixtures/briefs'
import { briefCall } from './support/brief-fixtures'

describe('ideas outside the portfolio', () => {
  it('requires every hard figure, including the listing date in milliseconds', () => {
    const q = ideaQuote('ABC')
    const details = ideaDetails()
    expect(candidateFor(q, details, NOW)?.symbol).toBe('US.ABC')
    for (const key of ['exchange', 'quoteType', 'marketCap', 'regularMarketPrice', 'averageDailyVolume3Month', 'epsTrailingTwelveMonths', 'currency', 'firstTradeDateMilliseconds']) {
      expect(candidateFor({ ...q, [key]: undefined }, details, NOW), key).toBeNull()
    }
    for (const patch of [
      { quoteType: 'ETF' }, { exchange: 'PNK' }, { currency: 'CAD' }, { marketCap: 4.99e9 },
      { regularMarketPrice: 4.99 }, { averageDailyVolume3Month: 3999999 }, { epsTrailingTwelveMonths: 0 },
      { firstTradeDateMilliseconds: Date.parse('2024-12-19') }, { firstTradeDateMilliseconds: 0 },
      { longName: 'Example Preferred Stock' }, { symbol: 'ABC-WT' }, { longName: 'Example Acquisition Corp. Units' },
    ]) expect(candidateFor({ ...q, ...patch }, details, NOW), JSON.stringify(patch)).toBeNull()
    for (const patch of [
      { sector: undefined }, { sector: 'Energy' }, { sector: 'Basic Materials' }, { freeCashFlow: null }, { freeCashFlow: 0 }, { freeCashFlow: -1 }, { industry: null },
      { industry: 'Banks - Diversified', country: 'Brazil' }, { financialCurrency: null },
    ]) expect(candidateFor(q, { ...details, ...patch }, NOW)).toBeNull()
    expect(candidateFor({ ...q, firstTradeDateMilliseconds: new Date('2024-12-18') }, details, NOW)).toBeTruthy()
  })

  it('uses the stored peer score and requires the sector on read', () => {
    const row = idea('ABC')
    expect(readCandidate(row, NOW)).toEqual(row)
    expect(readCandidate({ ...row, score: NaN }, NOW)).toBeNull()
    expect(readCandidate({ ...row, facts: { ...row.facts, sector: undefined } }, NOW)).toBeNull()
  })

  it('pages all four screens and reads every eligible name once under the cap', async () => {
    const quotes = Array.from({ length: 50 }, (_, i) => ideaQuote('A' + String.fromCharCode(65 + Math.floor(i / 26), 65 + i % 26)))
    const page = vi.fn(async (_id: string, start: number) => ({ total: 50, quotes: quotes.slice(start, start + 25) }))
    const details = vi.fn(async (symbol: string) => ({ ...ideaDetails(), sector: symbol.at(-1) }))
    const list = await screenIdeas({ page, details }, NOW, ['US.ABX'])
    expect(page).toHaveBeenCalledTimes(8)
    expect(details).toHaveBeenCalledTimes(49)
    expect(details).not.toHaveBeenCalledWith('US.ABX')
    expect(list).toHaveLength(15)
    expect(new Set(list.map(i => i.symbol)).size).toBe(15)
    expect(excludedIssuer('US.BRK.B', ['BRK-A'])).toBe(true)
    expect(excludedIssuer('US.GOOGL', ['US.GOOG'])).toBe(true)
  })
})

const load = (over: Partial<GatherSources> = {}) => gather(MORNING, {
  sources: quietSources({
    investments: async () => investments([]), netWorth: async () => netWorth(),
    ideaScreen: async () => ({ at: NOW, candidates: [idea('ABC'), idea('XYZ')] }),
    watchlist: async () => ['ABC'], ...over,
  }), evidence: memoryEvidenceStore(), history: emptyHistory(), now: NOW,
})
const buy = (ticker: string) => briefCall('US.' + ticker, 'buy', { sourceIds: ['data-valuation-US.' + ticker] })

describe('morning ideas', () => {
  it('registers safe, citable valuation evidence for both steps and labels only a shown buy', async () => {
    const d = await load()
    for (const step of ['investigating', 'writing'] as const) {
      const text = renderDossier(d, step)
      expect(text).toContain('[data-valuation-US.ABC]')
      expect(text).toMatch(/score.*free cash flow.*30 days.*90 days/i)
    }
    expect(validateBrief(content({ calls: [buy('ABC')] }), d).errors).toEqual([])
    expect(d.ideas?.summary([buy('ABC')])).toEqual({ screened: 2, shown: [{ symbol: 'US.ABC', name: 'ABC Inc.', watched: true }] })
  })

  it('retains the next steps when the only call was a weak idea', async () => {
    const d = await load()
    const input = content({ calls: [{ ...buy('XYZ'), confidence: 50 }] })
    expect(salvageBrief(input, d)).toMatchObject({ calls: [], options: input.options })
  })

  it('distinguishes an empty list from stale data or a failed read', async () => {
    const screened = async (ideaScreen: GatherSources['ideaScreen']) => (await load({ ideaScreen })).ideas?.summary([]).screened
    expect(await screened(async () => ({ at: NOW, candidates: [] }))).toBe(0)
    expect(await screened(async () => ({ at: new Date(+NOW - 4 * 86400000), candidates: [idea('ABC')] }))).toBe(1)
    expect(await screened(async () => ({ at: new Date(+NOW - 4 * 86400000 - 1), candidates: [idea('ABC')] }))).toBeNull()
    expect(await screened(async () => { throw new Error('down') })).toBeNull()
  })

  it('applies holdings and cooldowns again at read time and refuses incomplete coverage', async () => {
    const d = await load({
      investments: async () => investments([position('US.ABC')]),
      netWorth: async () => netWorth([tracked('XYZ')]),
      ideaScreen: async () => ({ at: NOW, candidates: [idea('ABC'), idea('XYZ'), idea('OLD')] }),
      ideaExclusions: async () => ['OLD'],
    })
    expect(d.ideas?.summary([]).screened).toBe(0)
    expect((await load({ investments: async () => investments([], { unread_accounts: ['2'] }) })).ideas?.summary([]).screened).toBeNull()
  })

  it('refuses two buys, a quote without figures, another valuation, and a later price below the floor', async () => {
    const d = await load()
    const errors = (...calls: ReturnType<typeof buy>[]) => validateBrief(content({ calls }), d).errors.join()
    expect(errors(buy('ABC'), buy('XYZ'))).toMatch(/one buy/i)
    expect(salvageBrief(content({ calls: [buy('ABC'), buy('XYZ')] }), d)?.calls.length ?? 0).toBeLessThanOrEqual(1)
    expect(errors({ ...buy('ABC'), sourceIds: buy('XYZ').sourceIds })).toMatch(/valuation/i)
    d.quotes.set('US.NEW', d.quotes.get('US.ABC')!)
    expect(errors(buy('NEW'))).toMatch(/filter/i)
    d.quotes.get('US.ABC')!.price = 4
    expect(errors(buy('ABC'))).toMatch(/filter/i)
    expect(errors({ ...buy('XYZ'), confidence: 50 })).toMatch(/not strong enough: use hold or no view/)
  })

  it('allows a verified news lead and never requests a held or excluded symbol', async () => {
    const lookupIdea = vi.fn(async () => idea('NEW'))
    const d = await load({ lookupIdea, ideaExclusions: async () => ['OLD'], netWorth: async () => netWorth([tracked('GOOG')]) })
    const [story] = await d.book.add([{ title: 'NEW wins an order', url: 'https://example.com/news', excerpt: 'NEW beats expectations', kind: 'news', symbols: [] }])
    const tools = analystTools({}, d)
    const check = (symbol: string) => tools.check_idea!.execute!({ symbol, source_id: story!.id }, { toolCallId: '1', messages: [] })
    for (const symbol of ['US.OLD', 'US.GOOG', 'US.GOOGL', 'US.NEW and my portfolio']) await check(symbol)
    expect(lookupIdea).not.toHaveBeenCalled()
    expect(await check('US.NEW')).toMatchObject({ source_id: 'data-valuation-US.NEW' })
    expect(validateBrief(content({ calls: [buy('NEW')] }), d).errors).toEqual([])
    expect(d.ideas?.summary([buy('NEW')]).screened).toBe(2)
  })
})

it('fails closed when one broker account was unreadable', async () => {
  const d = await load({ netWorth: async () => netWorth([], { moomoo_status: 'partial' }) })
  expect(d.ideas?.summary([]).screened).toBeNull()
  expect(d.ideas?.candidates.size).toBe(0)
})

it('rotates through screens for 160 reads, including expensive active names, and stops actives at 200', async () => {
  const sizes = { undervalued_large_caps: 106, undervalued_growth_stocks: 270, growth_technology_stocks: 63, most_actives: 501 }
  const page = vi.fn(async (id: keyof typeof sizes, start: number) => {
    const prefix = 'ABCD'[Object.keys(sizes).indexOf(id)]!
    const quotes = Array.from({ length: Math.min(25, sizes[id] - start) }, (_, i) => ({
      ...ideaQuote(prefix + String.fromCharCode(65 + Math.floor((i + start) / 26), 65 + (i + start) % 26)),
      epsTrailingTwelveMonths: prefix === 'D' ? 0.1 : 1,
    }))
    return { total: sizes[id], quotes }
  })
  const details = vi.fn(async (_symbol: string) => ideaDetails())
  const list = await screenIdeas({ page, details }, NOW, [])
  expect(page).toHaveBeenCalledTimes(5 + 11 + 3 + 8)
  expect(page).not.toHaveBeenCalledWith('most_actives', 200)
  expect(details.mock.calls.map(([s]) => s[3]).join('')).toBe('ABCD'.repeat(40))
  expect(list).toHaveLength(3)
  expect(list[0]!.facts.sector).toBe('Technology')
})

it('uses sector percentiles from five peers, pooling smaller sectors and sharing tied ranks', async () => {
  const quotes = ['AAA', 'BBB', 'CCC', 'DDD', 'EEE', 'FFF'].map(ideaQuote)
  const list = await screenIdeas({
    page: async () => ({ total: quotes.length, quotes }),
    details: async symbol => ({
      ...ideaDetails(), sector: symbol === 'US.FFF' ? 'Utilities' : 'Technology',
      debtToEquity: (symbol.charCodeAt(3) - 65) * 10,
    }),
  }, NOW, [])
  expect(list.map(c => c.symbol)).toEqual(['US.AAA', 'US.BBB', 'US.CCC', 'US.FFF'])
  expect(list.map(c => Math.round(c.score * 100) / 100)).toEqual([56.67, 53.33, 50, 43.33])
})

it('weights quality, value and revisions 40/30/30 and gives a missing measure one quarter', async () => {
  const score = async (quote = {}, details = {}) => {
    const quotes = [{ ...ideaQuote('AAA'), epsTrailingTwelveMonths: 0.01, forwardPE: 10, ...quote }, ideaQuote('BBB')]
    const list = await screenIdeas({
      page: async () => ({ total: 2, quotes }),
      details: async s => s === 'US.AAA'
        ? { ...ideaDetails(), debtToEquity: 20, operatingMargin: 0.3, returnOnAssets: 0.2, freeCashFlow: 500e6, current: 1.2, ...details }
        : ideaDetails(),
    }, NOW, [])
    return list.find(c => c.symbol === 'US.AAA')!.score
  }
  expect(await score()).toBe(100)
  expect(await score({ forwardPE: null })).toBe(85)
  expect(await score({ forwardPE: -5, epsTrailingTwelveMonths: 1 })).toBe(85)
  expect(await score({ regularMarketChangePercent: 30, fiftyTwoWeekLow: 5, regularMarketVolume: 1e9 })).toBe(100)
  expect(await score({}, { financialCurrency: 'EUR' })).toBe(88.75)
  expect(await score({}, { returnOnAssets: null, operatingMargin: null, debtToEquity: null })).toBe(70)
  expect(await score({}, { d30: null, d90: null })).toBe(77.5)
  expect(await score({}, { d90: 2 })).toBe(85)
  expect(await score({}, { d30: 2 })).toBe(85)
})

it('applies sector exclusions to news leads and never invents a peer score for them', async () => {
  const row = idea('NEW')
  const d = await load({ lookupIdea: async () => row })
  const [story] = await d.book.add([{ title: 'NEW raises guidance', url: 'https://example.com/new', excerpt: '', kind: 'news', symbols: [] }])
  const check = () => analystTools({}, d).check_idea!.execute!({ symbol: 'US.NEW', source_id: story!.id }, { toolCallId: '1', messages: [] })
  for (const sector of ['Energy', 'Basic Materials']) {
    row.facts.sector = sector
    expect(await check()).toHaveProperty('error')
  }
  row.facts.sector = 'Technology'
  expect(await check()).toMatchObject({ data: expect.not.stringMatching(/screen score/i) })
})

it('does not read ideas or watchlists outside the morning', async () => {
  const read = vi.fn()
  const d = await gather({ ...MORNING, kind: 'midday' }, {
    sources: quietSources({ ideaScreen: read, ideaExclusions: read, watchlist: read }),
    evidence: memoryEvidenceStore(), history: emptyHistory(), now: NOW,
  })
  expect(read).not.toHaveBeenCalled()
  expect(d.ideas).toBeUndefined()
})

it('will not admit a foreign bank receipt or a conflicting security type', () => {
  const q = ideaQuote('ABC')
  expect(candidateFor({ ...q, typeDisp: 'ETF' }, ideaDetails(), NOW)).toBeNull()
  expect(candidateFor({ ...q, shortName: 'ABC ADR' }, { ...ideaDetails(), industry: 'Banks - Regional' }, NOW)).toBeNull()
})

it('accepts the last close over the weekend but rejects a stale or undated Yahoo idea quote', async () => {
  const { liveSources } = await import('../../server/lib/briefs/gather')
  const quote = vi.fn()
  vi.doMock('../../server/lib/yahoo', async original => ({
    ...await original<typeof import('../../server/lib/yahoo')>(), yahooClient: { quote }, getScreenDetails: async () => ideaDetails(),
  }))
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const lookup = liveSources().lookupIdea
    const close = new Date('2026-12-18T21:00Z')
    const sunday = new Date('2026-12-20T12:00Z')
    vi.setSystemTime(sunday)
    quote.mockResolvedValue({ ...ideaQuote('ABC'), regularMarketTime: close })
    expect((await lookup('US.ABC', sunday))?.symbol).toBe('US.ABC')
    const monday = new Date('2026-12-21T23:00Z')
    vi.setSystemTime(monday)
    expect(await lookup('US.ABC', monday)).toBeNull()
    quote.mockResolvedValue(ideaQuote('ABC'))
    expect(await lookup('US.ABC', monday)).toBeNull()
    quote.mockResolvedValue({ ...ideaQuote('ABC'), regularMarketTime: new Date('2026-12-21T21:00Z') })
    expect((await lookup('US.ABC', monday))?.symbol).toBe('US.ABC')

    const holiday = new Date('2026-12-25T23:00Z')
    vi.setSystemTime(holiday)
    const earlyClose = new Date('2026-12-24T18:00Z')
    quote.mockImplementation(async (symbol: string) => ({
      ...ideaQuote(symbol), regularMarketTime: earlyClose, marketState: 'CLOSED',
    }))
    expect((await lookup('US.ABC', holiday))?.symbol).toBe('US.ABC')
  }
  finally {
    vi.useRealTimers()
    vi.doUnmock('../../server/lib/yahoo')
  }
})

it('values insurers on earnings alone, whatever their free cash flow, and does not show it', async () => {
  const score = async (industry: string, freeCashFlow: number) => {
    const names = ['AAA', 'BBB', 'CCC']
    const list = await screenIdeas({
      page: async id => ({ total: id === 'most_actives' ? 3 : 0, quotes: id === 'most_actives' ? names.map(ideaQuote) : [] }),
      details: async symbol => symbol === 'US.AAA' ? { ...ideaDetails(), industry, freeCashFlow } : ideaDetails(),
    }, NOW, [])
    return Object.fromEntries(list.map(i => [i.symbol, i.score]))
  }
  const [poor, rich] = [await score('Insurance - Life', 1), await score('Insurance - Life', 1e12)]
  expect(rich).toEqual(poor)
  // Equal on every measure that counts, so neither side is penalised for a figure that means nothing.
  expect(new Set(Object.values(poor)).size).toBe(1)
  expect((await score('Software', 1e12))['US.AAA']).toBeGreaterThan((await score('Software', 1))['US.AAA']!)

  const insurer = candidateFor(ideaQuote('AAA'), { ...ideaDetails(), industry: 'Insurance - Life' }, NOW)!
  expect(describeIdea(insurer, NOW)).not.toMatch(/free cash flow/i)
  expect(describeIdea(insurer, NOW)).toMatch(/times trailing earnings/)
})
