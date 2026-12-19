import { describe, expect, it } from 'vitest'
import type { BriefContent } from '../../types/briefs'
import { gather, type GatherSources } from '../../server/lib/briefs/gather'
import { stakeOf, validateBrief } from '../../server/lib/briefs/validate'
import { MORNING, NOW, content, emptyHistory, investments, memoryEvidenceStore, netWorth, position, quietSources, tracked } from '../fixtures/briefs'

type Call = BriefContent['calls'][number]
type Development = BriefContent['developments'][number]

const CLOSE = { ...MORNING, kind: 'market_close' as const, market: 'US' as const, localDate: '2026-12-18', trigger: null }
const dossier = (sources: Partial<GatherSources> = {}, brief: typeof MORNING | typeof CLOSE = CLOSE) =>
  gather(brief, { sources: quietSources(sources), evidence: memoryEvidenceStore(), history: emptyHistory(), now: NOW })

const call = (over: Partial<Call> = {}): Call => ({ symbol: 'US.NVDA', action: 'hold', confidence: 55, reason: 'Demand is intact.', sourceIds: ['data-position-US.NVDA'], invalidation: 'A cut to data-centre guidance.', ...over })
const development = (over: Partial<Development> = {}): Development => ({ title: 'T', evidence: 'reported', sourceIds: ['data-position-US.NVDA'], meaning: 'M', counterpoint: 'C', symbols: ['US.NVDA'], isNew: true, ...over })
const errorsFor = async (over: Partial<BriefContent>, sources?: Partial<GatherSources>) => validateBrief(content(over), await dossier(sources)).errors

describe('validateBrief', () => {
  it('accepts a sound brief unchanged', async () => {
    const input = content({ developments: [development()], calls: [call()] })
    expect(validateBrief(input, await dossier())).toEqual({ content: input, errors: [] })
  })

  it('rejects a source or symbol that was not gathered', async () => {
    expect(await errorsFor({ developments: [development({ sourceIds: ['news-made-up'] })] })).toEqual([expect.stringMatching(/news-made-up/)])
    expect(await errorsFor({ calls: [call({ sourceIds: ['https://reuters.com/x'] })] })).toEqual([expect.stringMatching(/reuters/)])
    expect(await errorsFor({ calls: [call({ symbol: 'US.FAKE' })] })).toEqual([expect.stringMatching(/US\.FAKE/)])
    expect(await errorsFor({ developments: [development({ symbols: ['US.FAKE'] })] })).toEqual([expect.stringMatching(/US\.FAKE/)])
  })

  it('maps a bare or Yahoo-style ticker to the holding it names', async () => {
    const d = await dossier({ investments: async () => investments([position('US.NVDA'), position('HK.00700')]) })
    const r = validateBrief(content({ calls: [call({ symbol: 'nvda' }), call({ symbol: '0700.HK', sourceIds: ['data-position-HK.00700'] })] }), d)
    expect(r.errors).toEqual([])
    expect(r.content!.calls.map(c => c.symbol)).toEqual(['US.NVDA', 'HK.00700'])
  })

  it('rejects calls that make no sense for the position', async () => {
    const sources: Partial<GatherSources> = {
      investments: async () => investments([position('US.NVDA')]),
      netWorth: async () => netWorth([tracked('GF_KWSP')]),
    }
    const d = await dossier(sources)
    d.quotes.set('US.AMD', { price: 100, previousClose: null, currency: 'USD', changePct: null })
    const errors = (c: Partial<Call>) => validateBrief(content({ calls: [call(c)] }), d).errors
    expect(errors({ action: 'buy' })).toEqual([expect.stringMatching(/add/)])
    for (const action of ['trim', 'sell', 'hold', 'add'] as const) expect(errors({ symbol: 'US.AMD', action })).toEqual([expect.stringMatching(/not held/)])
    d.book.addData({ id: 'data-market_snapshot-US.AMD', title: 'AMD', url: '/research/US.AMD', excerpt: '', withoutAmounts: null, symbols: ['US.AMD'] })
    expect(errors({ symbol: 'US.AMD', action: 'buy', sourceIds: ['data-market_snapshot-US.AMD'] })).toEqual([])
    expect(errors({ symbol: 'GF_KWSP', action: 'sell' })).toEqual([expect.stringMatching(/locked/)])
    expect(errors({ symbol: 'GF_KWSP', action: 'no_view', sourceIds: [] })).toEqual([])
  })

  it('allows only no_view when the position could not be read', async () => {
    const d = await dossier({ investments: async () => { throw new Error('down') }, netWorth: async () => { throw new Error('down') } })
    d.quotes.set('US.NVDA', { price: 100, previousClose: null, currency: 'USD', changePct: null })
    expect(stakeOf(d, 'US.NVDA')).toBe('unknown')
    expect(validateBrief(content({ calls: [call({ action: 'buy', sourceIds: ['data-plan'] })] }), d).errors.join()).toMatch(/could not be read/)
    expect(validateBrief(content({ calls: [call({ action: 'no_view', sourceIds: [] })] }), d).errors).toEqual([])
  })

  it('does not call a symbol unheld when one account is missing', async () => {
    const d = await dossier({ investments: async () => investments([position('US.NVDA')], { unread_accounts: ['2'] }), netWorth: async () => netWorth([]) })
    expect(stakeOf(d, 'US.AMD')).toBe('unknown')
    expect(stakeOf(d, 'US.NVDA')).toBe('held')
  })

  it('wants evidence behind any call that is not no_view, and one call per symbol', async () => {
    expect(await errorsFor({ calls: [call({ sourceIds: [] })] })).toEqual([expect.stringMatching(/source/)])
    expect(await errorsFor({ calls: [call(), call({ symbol: 'NVDA', action: 'trim' })] })).toEqual([expect.stringMatching(/more than one/)])
  })

  it('rejects a price that contradicts the quote, and leaves other amounts alone', async () => {
    const wrong = ['The stock trades at $150.', 'It closed at US$1,000.50 and has room.', 'At a share price of $12 it is cheap.', 'NVDA last traded at 999 USD.', 'Nvidia shares closed at $150.', 'Its share price is $150.']
    for (const reason of wrong) expect(await errorsFor({ calls: [call({ reason })] }), reason).toEqual([expect.stringMatching(/price/)])
    const fine = ['The stock trades at $101.20.', 'Capex is now $50 billion.', 'It is now $5.5bn a quarter.', 'The offer is $150 a share.', 'It trades at 30 times earnings.',
      'USD/MYR traded at RM4.50.', 'Gold rallied and traded at US$2,800.', 'Gold traded at US$2,800 while Nvidia rose 2%.', 'The stock closed at HK$420 in Hong Kong.', 'AMD stock trades at $210.', 'AMD\'s share price is $210.']
    for (const reason of fine) expect(await errorsFor({ calls: [call({ reason })] }), reason).toEqual([])
  })

  it('rejects links in prose, wherever an article talked the model into putting one', async () => {
    expect(await errorsFor({ summary: 'Claim your shares at https://evil.example/x' })).toEqual([expect.stringMatching(/link/i)])
    expect(await errorsFor({ watch: ['see www.evil.example'] })).toEqual([expect.stringMatching(/link/i)])
  })

  it('cuts text and lists that run over a limit instead of failing the brief', async () => {
    const meaning = `${'A sentence that says something. '.repeat(40)}`
    const r = validateBrief(content({ headline: 'word '.repeat(60), watch: Array.from({ length: 9 }, (_, i) => `w${i}`), developments: [development({ meaning })] }), await dossier())
    expect(r.errors).toEqual([])
    expect(r.content!.headline.length).toBeLessThanOrEqual(160)
    expect(r.content!.watch).toHaveLength(6)
    expect(r.content!.developments[0]!.meaning).toMatch(/something\.$/)
    expect(r.content!.developments[0]!.meaning.length).toBeLessThanOrEqual(800)
  })

  it('reports a missing or invalid field in words the model can act on', async () => {
    const bad = validateBrief({ ...content(), calls: [{ ...call(), action: 'short' }] }, await dossier())
    expect(bad).toEqual({ content: null, errors: [expect.stringMatching(/^calls\.0\.action/)] })
    expect(validateBrief(null, await dossier()).content).toBeNull()
  })

  it('wants a call on every holding each morning, and can fill the ones still missing', async () => {
    const d = await dossier({}, MORNING)
    const input = content({ calls: [call()] })
    expect(validateBrief(input, d).errors).toEqual([expect.stringMatching(/US\.AMZN/)])
    const filled = validateBrief(input, d, { last: true })
    expect(filled.errors).toEqual([])
    expect(filled.content!.calls[1]).toMatchObject({ symbol: 'US.AMZN', action: 'no_view' })
  })

  it('lowers a "confirmed" that only news supports, and clears "new" on a story already reported', async () => {
    const d = await dossier()
    const [news] = await d.book.add([{ kind: 'news', title: 'Nvidia wins approval to resume chip sales', url: 'https://a.com/1', excerpt: 'x', symbols: ['US.NVDA'] }])
    news!.reported = true
    const r = validateBrief(content({ developments: [development({ evidence: 'confirmed', sourceIds: [news!.id] })] }), d)
    expect(r.content!.developments[0]).toMatchObject({ evidence: 'reported', isNew: false })
  })

  describe('what confirms a development', () => {
    const url = (n: number) => `https://www.sec.gov/Archives/edgar/data/1/00000000012600000${n}/a.htm`
    async function setup() {
      const d = await dossier()
      const [read, unread, fed, news] = await d.book.add([
        { kind: 'filing', title: 'NVDA 8-K', url: url(1), excerpt: 'Text', read: true, symbols: ['US.NVDA'], form: '8-K' },
        { kind: 'filing', title: 'NVDA 10-Q', url: url(2), excerpt: 'Not read yet.', symbols: ['US.NVDA'], form: '10-Q' },
        { kind: 'filing', title: 'FOMC statement', url: 'https://www.federalreserve.gov/a.htm', excerpt: 'Text', read: true, macro: true, symbols: [] },
        { kind: 'news', title: 'Nvidia wins approval to resume chip sales', url: 'https://a.com/1', excerpt: 'x', symbols: ['US.NVDA'] },
      ])
      const level = (sourceIds: string[], over: Partial<Development> = {}) =>
        validateBrief(content({ developments: [development({ evidence: 'confirmed', sourceIds, ...over })] }), d).content!.developments[0]!.evidence
      return { level, read: read!.id, unread: unread!.id, fed: fed!.id, news: news!.id }
    }

    it('is a filing that was read, an official release, or app data on the same symbol', async () => {
      const t = await setup()
      for (const id of [t.read, t.fed, 'data-position-US.NVDA']) expect(t.level([id]), id).toBe('confirmed')
    })
    it('is never an unread filing, account totals, or a document about somebody else', async () => {
      const t = await setup()
      for (const id of [t.unread, 'data-networth', 'data-investments', 'data-position-US.AMZN']) expect(t.level([id]), id).toBe('speculative')
      expect(t.level([t.read], { symbols: ['US.AMZN'] })).toBe('speculative')
      expect(t.level(['data-networth', t.news])).toBe('reported')
      expect(t.level(['data-networth'], { evidence: 'reported' })).toBe('speculative')
    })
  })

  it('wants a call to rest on something about that symbol, or on official or macro news', async () => {
    const d = await dossier()
    const [other, about, macro] = await d.book.add([
      { kind: 'news', title: 'Coffee prices climb on poor harvest in Brazil', url: 'https://a.com/1', excerpt: 'Beans.', symbols: [] },
      { kind: 'news', title: 'Chip makers rally as Nvidia lifts its outlook', url: 'https://a.com/2', excerpt: 'Up.', symbols: [] },
      { kind: 'news', title: 'Fed holds its policy rate and signals patience', url: 'https://a.com/3', excerpt: 'Rates.', symbols: [], macro: true },
    ])
    const errors = (action: Call['action'], ...sourceIds: string[]) => validateBrief(content({ calls: [call({ action, sourceIds })] }), d).errors
    for (const id of ['data-investments', 'data-networth', 'data-plan', 'data-position-US.AMZN', other!.id]) expect(errors('sell', id), id).toEqual([expect.stringMatching(/about US\.NVDA/)])
    for (const id of [about!.id, macro!.id]) expect(errors('add', id, 'data-networth'), id).toEqual([])
    for (const action of ['trim', 'sell', 'hold'] as const) expect(errors(action, 'data-position-US.NVDA')).toEqual([])
    expect(errors('add', 'data-position-US.NVDA')).toEqual([expect.stringMatching(/own position/)])
  })

  it('sees two spellings of one listing as one holding', async () => {
    const d = await dossier({ investments: async () => investments([position('HK.00700', { currency: 'HKD' })]) })
    const own = { sourceIds: ['data-position-HK.00700'] }
    expect(validateBrief(content({ calls: [call({ symbol: 'HK.00700', action: 'sell', ...own }), call({ symbol: 'HK.0700', action: 'buy', ...own })] }), d).errors.join()).toMatch(/more than one/)
    expect(validateBrief(content({ calls: [call({ symbol: 'US.0700.HK', ...own })] }), d).errors.join()).toMatch(/US\.0700\.HK/)
  })

  it('lets a brief name an index or a looked-up ticker, but not make a call on it', async () => {
    const d = await dossier()
    d.mentions.add('^HSI').add('US.SPY')
    expect(validateBrief(content({ developments: [development({ symbols: ['^HSI', 'SPY'] })] }), d).errors).toEqual([])
    expect(validateBrief(content({ calls: [call({ symbol: 'SPY', action: 'buy' })] }), d).errors.join()).toMatch(/quote/)
  })

  it('does not let an earlier open call stand in for a quote', async () => {
    const d = await dossier()
    d.openCalls.push({ symbol: 'US.AMD', action: 'buy', confidence: 50, reason: 'r', invalidation: 'i', priceAtCall: 1, currency: 'USD', createdAt: '2026-12-01T00:00:00Z' })
    expect(validateBrief(content({ calls: [call({ symbol: 'US.AMD', action: 'buy' })] }), d).errors.join()).toMatch(/quote/)
  })

  it('trades only what moomoo itself shows as held', async () => {
    const d = await dossier({ investments: async () => { throw new Error('down') } })
    expect(stakeOf(d, 'US.NVDA')).toBe('unknown')
    const elsewhere = await dossier({ investments: async () => investments([position('US.NVDA')]) })
    expect(stakeOf(elsewhere, 'US.AMZN')).toBe('unknown')
  })

  it('trades nothing when the lock list could not be read', async () => {
    const d = await dossier({ planSettings: async () => { throw new Error('down') } })
    expect(validateBrief(content({ calls: [call({ action: 'sell' })] }), d).errors).toEqual([expect.stringMatching(/no_view/)])
    expect(validateBrief(content({ calls: [call({ action: 'no_view' })] }), d).errors).toEqual([])
  })

  it('checks a price in the headline or summary only where it names the ticker', async () => {
    expect(await errorsFor({ summary: 'A calm day. NVDA closed at $150.' })).toEqual([expect.stringMatching(/summary.*price/)])
    expect(await errorsFor({ headline: 'NVDA trades at $150' })).toEqual([expect.stringMatching(/headline.*price/)])
    expect(await errorsFor({ summary: 'It closed at $150. Oil traded at $60.' })).toEqual([])
  })

  describe('on the last try', () => {
    const last = async (over: Partial<BriefContent>, brief: typeof MORNING | typeof CLOSE = CLOSE) => validateBrief(content(over), await dossier({}, brief), { last: true })

    it('drops a bad development and keeps the rest, and says so', async () => {
      const r = await last({ developments: [development({ title: 'Nvidia admits a large accounting fraud', sourceIds: ['news-fake'] }), development({ title: 'Good' })] })
      expect(r.errors).toEqual([])
      expect(r.content!.developments.map(x => x.title)).toEqual(['Good'])
      expect(r.content!.gaps).toEqual([expect.stringMatching(/left out.*1 development/)])
    })

    it('turns a bad call on a holding into no_view, and drops one on anything else', async () => {
      const r = await last({ calls: [call({ action: 'buy' }), call({ symbol: 'US.FAKE' })] })
      expect(r.content!.calls).toEqual([expect.objectContaining({ symbol: 'US.NVDA', action: 'no_view', sourceIds: [] })])
      expect(r.content!.gaps).toEqual([expect.stringMatching(/2 calls/)])
    })

    it('gives no view where the answer contradicts itself', async () => {
      const r = await last({ calls: [call({ action: 'sell' }), call({ symbol: 'NVDA', action: 'hold' })] })
      expect(r.content!.calls.map(c => c.action)).toEqual(['no_view'])
    })

    it('removes only the offending sentence from the summary', async () => {
      const r = await last({ summary: 'A calm day. NVDA closed at $150. Rates held.' })
      expect(r.content!.summary).toBe('A calm day. Rates held.')
    })

    it('does not leave a dropped story in the headline', async () => {
      const r = await last({
        headline: 'Nvidia admits large accounting fraud', summary: 'Nvidia admits a large accounting fraud. Amazon was flat.',
        developments: [development({ title: 'Nvidia admits a large accounting fraud', sourceIds: ['news-fake'] }), development({ title: 'Amazon holds steady', symbols: ['US.AMZN'], sourceIds: ['data-position-US.AMZN'] })],
      })
      expect(r.content).toMatchObject({ headline: 'Amazon holds steady', summary: 'Amazon was flat.' })
    })

    it('drops an item in the wrong shape without losing the others', async () => {
      const r = validateBrief({ ...content(), calls: [call(), { ...call({ symbol: 'US.AMZN' }), confidence: 400 }] }, await dossier(), { last: true })
      expect(r.content!.calls.map(c => c.symbol)).toEqual(['US.NVDA'])
    })

    it('gives up when nothing usable is left', async () => {
      const r = await last({ headline: 'See https://evil.example', summary: 'See https://evil.example' })
      expect(r.content).toBeNull()
      expect(r.errors.join()).toMatch(/link/)
    })
  })

  it('carries every gathered gap into the brief, whatever the model wrote', async () => {
    const d = await dossier({ fedReleases: async () => { throw new Error('down') } })
    const r = validateBrief(content({ gaps: ['My own lookup failed.'] }), d)
    expect(r.content!.gaps).toEqual([expect.stringMatching(/Federal Reserve/), 'My own lookup failed.'])
  })
})
