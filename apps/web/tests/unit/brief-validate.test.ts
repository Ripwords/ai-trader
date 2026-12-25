import { describe, expect, it } from 'vitest'
import type { BriefContent } from '../../types/briefs'
import { gather, type GatherSources } from '../../server/lib/briefs/gather'
import { salvageBrief, stakeOf, validateBrief } from '../../server/lib/briefs/validate'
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
    expect(validateBrief(input, await dossier())).toEqual({ content: input, errors: [], unmatched: [] })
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
    expect(errors({ symbol: 'US.AMD', action: 'buy', sourceIds: ['data-market_snapshot-US.AMD'] }).join()).toMatch(/morning/)
    expect(errors({ symbol: 'GF_KWSP', action: 'sell' })).toEqual([expect.stringMatching(/locked/)])
    expect(errors({ symbol: 'GF_KWSP', action: 'no_view', sourceIds: [] })).toEqual([])
  })

  it('refuses a trim smaller than a board lot, even as the only call', async () => {
    const d = await dossier({ investments: async () => investments([position('HK.00700', { qty: 299 })]) })
    const input = content({ calls: [call({ symbol: '0700.HK', action: 'trim', sourceIds: ['data-position-HK.00700'] })] })
    expect(validateBrief(input, d).errors.join()).toMatch(/lot.*hold or sell/i)
    expect(salvageBrief(input, d)?.calls[0]?.action).toBe('no_view')
    const errors = validateBrief({ ...input, summary: 'word '.repeat(51) }, d).errors.join()
    expect(errors).toMatch(/hold or sell/i)
    expect(errors).toContain('summary')
  })

  it('requires a later company source after a sale, even when valuation supports the call', async () => {
    const d = await dossier({ fills: async () => [{ code: 'US.NVDA', side: 'SELL', qty: 5, fill_at: '2026-12-14T10:00:00' }] })
    const [old, macro, other, undated, news, filing] = await d.book.add([
      { kind: 'news', title: 'Nvidia loses a contract', url: 'https://a.com/1', excerpt: '', symbols: ['US.NVDA'], publishedAt: '2026-12-13' },
      { kind: 'news', title: 'Fed holds rates', url: 'https://a.com/2', excerpt: '', symbols: [], macro: true, publishedAt: '2026-12-15' },
      { kind: 'filing', title: 'Amazon filing', url: 'https://a.com/3', excerpt: '', symbols: ['US.AMZN'], publishedAt: '2026-12-15' },
      { kind: 'news', title: 'Nvidia sees demand weaken', url: 'https://a.com/4', excerpt: '', symbols: ['US.NVDA'] },
      { kind: 'news', title: 'Nvidia warns of lower margins', url: 'https://a.com/5', excerpt: '', symbols: [], publishedAt: '2026-12-15' },
      { kind: 'filing', title: 'Nvidia cuts guidance', url: 'https://a.com/6', excerpt: 'Demand fell.', symbols: ['US.NVDA'], publishedAt: '2026-12-16', read: true },
    ])
    for (const action of ['sell', 'trim'] as const) {
      const errors = (...ids: string[]) => validateBrief(content({ calls: [call({ action, sourceIds: ['data-valuation-US.NVDA', ...ids] })] }), d).errors
      expect(errors().join()).toMatch(/after.*2026-12-14/)
      expect(errors(old!.id, macro!.id, other!.id, undated!.id).join()).toMatch(/after.*2026-12-14/)
      expect(errors(news!.id)).toEqual([])
      expect(errors(filing!.id)).toEqual([])
    }
  })

  it.each(['fill', 'account'])('still blocks another sale when a different %s could not be read', async (missing) => {
    const d = await dossier({
      investments: async () => investments([position('US.AAPL', { qty: 4.0138 })], { accounts: ['1', '2'] }),
      fills: async ({ acc_id }) => {
        if (acc_id === '1') return [{ code: 'US.AAPL', side: 'SELL', qty: 0.0138, fill_at: '2026-12-14T10:00:00' }]
        if (missing === 'account') throw new Error('down')
        return [{ code: 'US.AAPL', side: 'BUY', qty: null, fill_at: '2026-12-15T10:00:00' }]
      },
    })
    expect(d.gaps.join()).toMatch(/trade history/i)
    expect(d.positions.get('US.AAPL')?.facts).toMatchObject({
      salesRead: false, trimShares: 1, lastSale: { date: '2026-12-14', shares: 0.0138 },
    })
    expect(d.book.get('data-position-US.AAPL')?.excerpt).toContain('sold 0.0138 shares')
    for (const action of ['trim', 'sell'] as const) {
      const input = content({ calls: [call({ symbol: 'US.AAPL', sourceIds: ['data-position-US.AAPL'], action })] })
      expect(validateBrief(input, d).errors.join()).toMatch(/after.*2026-12-14/)
    }
  })

  it.each([true, false])('keeps the sale time when a quantity is missing (split fill %s)', async split => {
    const d = await dossier({ fills: async () => [
      ...(split ? [{ code: 'US.NVDA', side: 'SELL' as const, qty: 2, fill_at: '2026-12-14T10:00:00' }] : []),
      { code: 'US.NVDA', side: 'SELL', qty: null, fill_at: '2026-12-14T11:00:00' },
    ] })
    expect(d.positions.get('US.NVDA')).toMatchObject({
      lastSaleAt: Date.parse('2026-12-14T16:00Z'), text: expect.stringMatching(/sold.*unknown/),
      facts: { salesRead: false, lastSale: { date: '2026-12-14', shares: null } },
    })
    expect(validateBrief(content({ calls: [call({ action: 'trim' })] }), d).errors.join()).toMatch(/after.*2026-12-14/)
  })

  it('checks publication time against the last fill on the sale date', async () => {
    const d = await dossier({ fills: async () => [
      { code: 'US.NVDA', side: 'SELL', qty: 2, fill_at: '2026-12-14T11:00:00' },
      { code: 'US.NVDA', side: 'SELL', qty: 1, fill_at: '2026-12-14T10:00:00' },
    ] })
    for (const [hour, allowed] of [[15, false], [16, false], [17, true]] as const) {
      const [source] = await d.book.add([{
        kind: 'news', title: `Nvidia changes outlook at ${hour}`, url: `https://a.com/${hour}`, excerpt: '',
        symbols: ['US.NVDA'], publishedAt: `2026-12-14T${hour}:00:00Z`,
      }])
      const input = content({ calls: [call({ action: 'sell', sourceIds: [source!.id] })] })
      expect(validateBrief(input, d).errors.length === 0).toBe(allowed)
    }
  })

  it('permits a trim after 30 days or when history failed', async () => {
    const input = content({ calls: [call({ action: 'trim' })] })
    const old = await dossier({ fills: async () => [{ code: 'US.NVDA', side: 'SELL', qty: 3, fill_at: '2026-11-17T12:00:00' }] })
    expect(validateBrief(input, old).errors).toEqual([])
    const missing = await dossier({ fills: async () => { throw new Error('limit') } })
    expect(validateBrief(input, missing).errors).toEqual([])
    expect(validateBrief(input, missing).content!.gaps.join()).toMatch(/trade history/i)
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
    const wrong = ['NVDA last traded at 999 USD.', 'Nvidia shares closed at $150.', 'Nvidia\'s share price is $150.']
    for (const reason of wrong) expect(await errorsFor({ calls: [call({ reason })] }), reason).toEqual([expect.stringMatching(/price/)])
    const fine = ['NVDA trades at $101.20.', 'Gold was the hedge and traded at US$2,800 as Nvidia rose 2%.', 'Reassess if NVDA trades at $80.', 'Capex is now $50 billion.', 'It is now $5.5bn a quarter.', 'The offer is $150 a share.', 'It trades at 23 times forward earnings.',
      'USD/MYR traded at RM4.50.', 'Gold rallied and traded at US$2,800.', 'Gold traded at US$2,800 while Nvidia rose 2%.', 'The stock closed at HK$420 in Hong Kong.', 'AMD stock trades at $210.', 'AMD\'s share price is $210.']
    for (const reason of fine) expect(await errorsFor({ calls: [call({ reason })] }), reason).toEqual([])
  })

  it('rejects links in prose, wherever an article talked the model into putting one', async () => {
    expect(await errorsFor({ summary: 'Claim your shares at https://evil.example/x' })).toEqual([expect.stringMatching(/link/i)])
    expect(await errorsFor({ watch: ['see www.evil.example'] })).toEqual([expect.stringMatching(/link/i)])
  })

  it('only clips at the character limit on the last try, preferring complete sentences', async () => {
    const d = await dossier()
    const input = content({
      headline: 'word '.repeat(60), summary: 'One. Two. Three.',
      developments: [development({ meaning: 'Demand fell. Orders fell too. ' + 'demand '.repeat(40), counterpoint: 'orders '.repeat(30) })],
      calls: [call({ reason: 'Growth fell from 25% to 12% on $3 billion revenue.', invalidation: 'cut '.repeat(20).trim() })],
    })
    expect(validateBrief(input, d).errors.join()).toMatch(/headline/)
    const out = salvageBrief(input, d)!
    expect(out.headline).toBe('word '.repeat(20).trim() + '…')
    expect(out.summary).toBe(input.summary)
    expect(out.developments[0]!.meaning).toBe('Demand fell. Orders fell too.')
    expect(out.developments[0]!.counterpoint).toBe('orders '.repeat(28).trim() + '…')
    expect(out.calls).toEqual(input.calls)
  })

  it('allows a quarter extra in words and treats sentences and figures as style', async () => {
    const input = content({
      summary: 'a '.repeat(49) + 'end.', headline: 'x '.repeat(12) + 'end',
      developments: [development({ title: 'a '.repeat(12).trim(), meaning: 'm '.repeat(30).trim(), counterpoint: 'Stop. Wait.' })],
      calls: [call({ reason: 'Q3 10-Q. FY2027 sales rose 5% ' + 'x '.repeat(19) + 'end.', invalidation: 'i '.repeat(15).trim() })],
    })
    expect(validateBrief(input, await dossier())).toEqual({ unmatched: [], content: input, errors: [] })
  })

  it('asks for repair above a quarter extra in words or over the character or list limits', async () => {
    const errors = await errorsFor({
      summary: 'a '.repeat(51), headline: 'x '.repeat(14), watch: ['a', 'b', 'c', 'd'], gaps: ['g'.repeat(161)],
      developments: Array.from({ length: 5 }, () => development({ title: 'a '.repeat(14), meaning: 'm '.repeat(37), counterpoint: 'c '.repeat(24) })),
      calls: [call({ reason: 'r '.repeat(31), invalidation: 'i '.repeat(18) })],
    })
    for (const field of ['summary', 'headline', 'watch', 'gaps', 'developments', 'title', 'meaning', 'counterpoint', 'reason', 'invalidation']) expect(errors.join()).toContain(field)
  })

  it('reports a missing or invalid field in words the model can act on', async () => {
    const bad = validateBrief({ ...content(), calls: [{ ...call(), action: 'short' }] }, await dossier())
    expect(bad).toEqual({ content: null, unmatched: [], errors: [expect.stringMatching(/^calls\.0\.action/)] })
    expect(validateBrief(null, await dossier()).content).toBeNull()
  })

  it('wants a call on every holding each morning, and can fill the ones still missing', async () => {
    const d = await dossier({}, MORNING)
    const input = content({ calls: [call()] })
    expect(validateBrief(input, d).errors).toEqual([expect.stringMatching(/US\.AMZN/)])
    expect(salvageBrief(input, d)!.calls[1]).toMatchObject({ symbol: 'US.AMZN', action: 'no_view' })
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

  it('checks the subject even when the news came from a ticker search', async () => {
    const d = await dossier({
      investments: async () => investments([position('US.A')]),
      netWorth: async () => netWorth([tracked('A', { name: 'Agilent Technologies' })]),
      news: async () => ({ ticker: [{ title: 'A new product launch for Apple', url: 'https://a.com/1', content: 'Apple news' }], macro: [], contextual: [] }),
    })
    const sourceIds = [d.book.items().find(i => i.kind === 'news')!.id]
    const result = validateBrief(content({
      calls: [call({ symbol: 'US.A', action: 'add', sourceIds })],
      developments: [development({ symbols: ['US.A'], sourceIds })],
    }), d)
    expect(result.errors.join()).toMatch(/about US\.A/)
    expect(result.content!.developments[0]!.evidence).toBe('speculative')
  })

  it('takes a company name from a verified quote, and an unrelated story for neither a call nor "reported"', async () => {
    const d = await dossier({ investments: async () => investments([position('US.AMD'), position('US.A')]), netWorth: async () => netWorth([]) })
    d.names.set('US.AMD', 'Advanced Micro Devices, Inc.')
    const [named, apple] = await d.book.add([
      { kind: 'news', title: 'Advanced Micro Devices wins major contract', url: 'https://a.com/1', excerpt: 'x', symbols: [] },
      { kind: 'news', title: 'A new product launch for Apple', url: 'https://a.com/2', excerpt: 'x', symbols: [] },
    ])
    expect(validateBrief(content({ calls: [call({ symbol: 'US.AMD', action: 'add', sourceIds: [named!.id] })] }), d).errors).toEqual([])
    expect(validateBrief(content({ calls: [call({ symbol: 'US.A', action: 'add', sourceIds: [apple!.id] })] }), d).errors.join()).toMatch(/nothing about US\.A/)
    const level = (id: string) => validateBrief(content({ developments: [development({ symbols: ['US.AMD'], sourceIds: [id] })] }), d).content!.developments[0]!.evidence
    expect([level(named!.id), level(apple!.id)]).toEqual(['reported', 'speculative'])
  })

  it('makes a call only on an ordinary security', async () => {
    const d = await dossier({ investments: async () => investments([position('US.NVDA270115C200000')]) })
    d.quotes.set('US.GC=F', { price: 100, previousClose: null, currency: 'USD', changePct: null })
    expect(validateBrief(content({ calls: [call({ symbol: 'US.GC=F', action: 'buy' })] }), d).errors.join()).toMatch(/ordinary/)
    expect(validateBrief(content({ calls: [call({ symbol: 'US.NVDA270115C200000', action: 'sell' })] }), d).errors.join()).toMatch(/ordinary/)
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
    const last = async (over: Partial<BriefContent>, brief: typeof MORNING | typeof CLOSE = CLOSE) => ({ content: salvageBrief(content(over), await dossier({}, brief)) })

    it('rejects a malformed collection even when there is nothing else to check', async () => {
      expect(salvageBrief({ ...content({ headline: 'Sell NVDA now' }), calls: {} }, await dossier())).toBeNull()
    })

    it('applies limits to the items that survive validation', async () => {
      const bad = development({ sourceIds: ['unknown'] })
      const r = await last({
        developments: [...Array.from({ length: 8 }, () => bad), development()],
        watch: [...Array.from({ length: 6 }, () => 'www.example.org'), 'Earnings'],
      })
      expect(r.content?.developments).toEqual([development()])
      expect(r.content?.watch).toEqual(['Earnings'])
    })

    it('drops a bad development and keeps the rest, and says so', async () => {
      const r = await last({ developments: [development({ title: 'Nvidia admits a large accounting fraud', sourceIds: ['news-fake'] }), development({ title: 'Good' })] })
      expect(r.content!.developments.map(x => x.title)).toEqual(['Good'])
      expect(r.content!.gaps).toEqual([expect.stringMatching(/left out.*1 development/)])
    })

    it('turns a bad call on a holding into no_view, and drops one on anything else', async () => {
      const r = await last({ calls: [call({ action: 'buy' }), call({ symbol: 'US.FAKE' }), call({ symbol: 'US.AMZN', sourceIds: ['data-position-US.AMZN'] })] })
      expect(r.content!.calls.slice(1)).toEqual([expect.objectContaining({ symbol: 'US.NVDA', action: 'no_view', sourceIds: [] })])
      expect(r.content!.gaps).toEqual([expect.stringMatching(/2 calls/)])
    })

    it('gives no view where the answer contradicts itself', async () => {
      const r = await last({ calls: [call({ action: 'sell' }), call({ symbol: 'NVDA', action: 'hold' })], developments: [development({ title: 'Amazon holds steady', symbols: ['US.AMZN'], sourceIds: ['data-position-US.AMZN'] })] })
      expect(r.content!.calls.map(c => c.action)).toEqual(['no_view'])
    })

    it('keeps the model\'s headline and summary while nothing was rejected', async () => {
      const r = await last({ headline: 'A calm day', summary: 'Rates held.', calls: [call()] })
      expect(r.content).toMatchObject({ headline: 'A calm day', summary: 'Rates held.' })
    })

    describe('writes the headline and summary itself once anything was rejected', () => {
      const selling = { headline: 'Sell Nvidia now', summary: 'Sell NVDA now because demand has collapsed.' }
      const amazon = development({ title: 'Amazon holds steady', symbols: ['US.AMZN'], sourceIds: ['data-position-US.AMZN'] })
      const bad: Array<[string, Record<string, unknown>]> = [
        ['a malformed collection', { ...selling, calls: {}, developments: [amazon] }],
        ['a discarded watch item', { ...selling, watch: ['www.example.org'], developments: [amazon] }],
        ['a discarded gap', { ...selling, gaps: ['www.example.org'], developments: [amazon] }],
        ['a cut list', { ...selling, developments: Array.from({ length: 9 }, () => amazon) }],
        ['a rejected call', { ...selling, calls: [call({ action: 'sell', sourceIds: ['news-fake'] })], developments: [amazon] }],
        ['a rejected development', { ...selling, developments: [development({ title: 'Nvidia demand collapses', sourceIds: ['news-fake'] }), amazon] }],
        ['a malformed development', { ...selling, developments: [development({ sourceIds: [] }), amazon] }],
        ['a malformed call', { ...selling, calls: [{ ...call(), action: 'short' }], developments: [amazon] }],
        ['a wrong price in the headline', { headline: 'NVDA trades at $150', summary: 'Sell now.', developments: [amazon] }],
        ['a missing summary', { ...selling, summary: undefined, developments: [amazon] }],
      ]
      it.each(bad)('after %s', async (_, input) => {
        const r = { content: salvageBrief({ ...content(), ...input }, await dossier()) }
        expect(r.content!.headline).toBe('Amazon holds steady')
        expect(r.content!.summary).toMatch(/2 holdings/)
        expect(`${r.content!.headline} ${r.content!.summary}`).not.toMatch(/sell|collapse|\$150/i)
      })
    })

    it('reports the portfolio move when no development survives', async () => {
      const r = await last({ headline: 'NVDA trades at $150', calls: [call()] })
      expect(r.content).toMatchObject({ headline: 'Investments +0.00% since the previous close', calls: [expect.objectContaining({ action: 'hold' })] })
    })

    it('publishes nothing the model wrote when its only finding was rejected', async () => {
      const fraud = { headline: 'Nvidia admits fraud', summary: 'Nvidia admits fraud.' }
      expect((await last({ ...fraud, developments: [development({ sourceIds: ['news-fake'] })] })).content).toBeNull()
      expect((await last({ ...fraud, developments: [development({ sourceIds: [] })] })).content).toBeNull()
    })

    it('survives a list that is too long and whose last item is also too long', async () => {
      const developments = [...Array.from({ length: 8 }, () => development()), development({ meaning: 'x'.repeat(900) })]
      const d = await dossier()
      expect(validateBrief(content({ developments }), d).errors.join()).toContain('developments')
      expect(salvageBrief(content({ developments }), d)!.developments).toHaveLength(4)
    })

    it('drops an item in the wrong shape without losing the others', async () => {
      const r = salvageBrief({ ...content(), calls: [call(), { ...call({ symbol: 'US.AMZN' }), confidence: 400 }] }, await dossier())
      expect(r!.calls.map(c => c.symbol)).toEqual(['US.NVDA'])
    })

    it('gives up when nothing usable is left', async () => {
      const r = await last({ headline: 'See https://evil.example', summary: 'See https://evil.example' })
      expect(r.content).toBeNull()
      expect(salvageBrief({}, await dossier())).toBeNull()
    })
  })

  it('carries every gathered gap into the brief, whatever the model wrote', async () => {
    const d = await dossier({ fedReleases: async () => { throw new Error('down') } })
    const r = validateBrief(content({ gaps: ['My own lookup failed.'] }), d)
    expect(r.content!.gaps).toEqual([expect.stringMatching(/Federal Reserve/), 'My own lookup failed.'])
  })
})

it.each(['trim', 'sell', 'add'] as const)('repairs a weak %s once then leaves no view', async (action) => {
  const d = await dossier()
  const input = content({ calls: [call({ action, confidence: 50, sourceIds: ['data-valuation-US.NVDA'] })] })
  expect(validateBrief(input, d).errors.join()).toContain('not strong enough: use hold or no view')
  expect(salvageBrief(input, d)?.calls[0]?.action).toBe('no_view')
  expect(validateBrief(content({ calls: [call({ confidence: 40 })] }), d).errors).toEqual([])
})

it('keeps trade instructions out of every part of the prose, even after repair', async () => {
  const d = await dossier()
  const input = content({
    headline: 'Buy Nvidia', summary: 'You should trim NVDA now.', calls: [call()],
    watch: ['Add to AMZN after results.', 'The board may sell a division.'],
    developments: [development({ meaning: 'Time to sell Amazon.' }), development({ title: 'NVDA is a buy' }), development({ title: 'Demand rose', counterpoint: 'Consider adding to Nvidia.' })],
  })
  expect(validateBrief(input, d).errors.length).toBeGreaterThanOrEqual(6)
  const saved = salvageBrief(input, d)!
  expect(saved.headline).not.toBe(input.headline)
  expect(saved.summary).not.toBe(input.summary)
  expect(saved.developments).toEqual([])
  expect(saved.watch).toEqual(['The board may sell a division.'])
  expect(await errorsFor({ headline: 'Nvidia in talks to buy a supplier', summary: 'Cloud spending may add to profits.' })).toEqual([])
})

it('keeps operating news and third-party trades while catching instructions about the owner’s money', async () => {
  const d = await dossier()
  d.mentions.add('US.AMD')
  const advice = [
    "It's time to sell NVDA.", 'Cut NVDA to 5%.', 'Scale back NVDA.', 'Lighten NVDA.', 'Offload NVDA.', 'Increase the position.',
    'NVDA should be trimmed', 'I recommend buying NVIDIA', 'AMD looks like a buy', 'A good time to add to NVDA',
    'We would trim Amazon', 'My pick is to buy NVDA', 'Reduce your tech exposure before earnings.',
    'Sell half the position now.', 'Consider adding to your holdings.', 'Exit your stake in the company.',
    'You should buy more shares.', 'After results, trim US.NVDA.', 'Accumulate Amazon on dips.',
    'Buy the stock below consensus.', 'Take profits. Sell $NVDA.', 'I would sell the holding today.',
    "I'd buy Nvidia after results.", 'We recommend trimming the position.', 'You should consider selling NVDA.',
  ]
  const news = [
    'Nvidia may now sell chips to China', 'Nvidia plans to buy a supplier and add capacity', 'TSMC should add two fabs',
    'Berkshire sells Apple shares', 'Berkshire may now sell Amazon shares', 'Funds should reduce exposure under the new rule.',
    'The CEO plans to sell NVDA shares in June.', 'Amazon could buy Nvidia chips next quarter.',
    'Analysts recommend buying NVDA after results.', 'Investors trim Amazon holdings as yields rise.',
    'Selling pressure eases on NVDA', 'Buy-back programme expands', 'Tariffs should add to costs',
    'The board voted to buy back shares.', 'Nvidia will buy chips and sell stock to fund expansion.',
    'Buy now, pay later rules tighten.', 'Buyers expect a supplier to add capacity for Amazon.',
    'The fund may trim its stake in NVDA.', 'A new factory should add to Nvidia revenue.',
    'Buy a supplier to expand capacity, says the CEO.', 'Sell widgets when the price rises.',
    'Nvidia should be added to the Dow next month.', 'The fund’s position should be trimmed under its mandate.',
    'A broker says NVDA is a buy.', 'Amazon is a buy-side client.', 'Berkshire says its stake should be sold.',
    'Analysts say the stock is a sell.', 'Buy a laptop with Nvidia graphics.',
  ]
  for (const summary of advice) expect(validateBrief(content({ summary }), d).errors.join(), summary).toMatch(/trade advice/)
  for (const summary of news) expect(validateBrief(content({ summary }), d).errors, summary).toEqual([])
})

describe('general view options', () => {
  const step = { symbol: 'NVDA', text: 'Add NVDA if earnings growth reaches 20%.', sourceIds: ['data-position-US.NVDA'] }
  const last = { symbol: null, text: 'Set aside MYR 2,000 for bonds until they reach 5%.', sourceIds: ['data-plan'] }

  it('requires two or three options ending in a portfolio step and allows advice only there and in calls', async () => {
    const d = await dossier()
    for (const options of [undefined, [last], [last, step], [step, step, step, last]]) {
      expect(validateBrief({ ...content(), options }, d).errors.join()).toMatch(/options/)
    }
    const result = validateBrief({ ...content(), options: [step, last], general: last }, d)
    expect(result.errors).toEqual([])
    expect(result.content?.options).toEqual([{ ...step, symbol: 'US.NVDA' }, last])
    expect(result.content).not.toHaveProperty('general')
  })

  it.each([
    { symbol: 'US.FAKE' }, { sourceIds: ['unknown'] }, { text: 'Visit https://example.com' },
    { symbol: null, text: 'NVDA closed at $999.' }, { text: 'word '.repeat(36) }, { text: 'x'.repeat(261) },
  ])('rejects then drops just the bad option %o', async (bad) => {
    const d = await dossier()
    const input = { ...content(), options: [{ ...step, ...bad }, last] }
    expect(validateBrief(input, d).errors.join()).toMatch(/option/)
    expect(salvageBrief(input, d)?.options).toEqual([last])
  })
})

describe('development areas', () => {
  const weekend = () => dossier({ investments: async () => investments([position('US.NVDA')]) }, MORNING)
  const answer = (developments: Development[]) => content({ developments, calls: [call()] })

  it('asks for areas then infers from sources or a named holding, dropping only ambiguous items', async () => {
    const d = await weekend()
    const [local, world] = await d.book.add([
      { kind: 'news', title: 'Local', url: 'https://a.example', symbols: [], area: 'local', excerpt: '' },
      { kind: 'news', title: 'World', url: 'https://b.example', symbols: [], area: 'global', excerpt: '' },
    ])
    const input = { ...answer([]), developments: [
      development({ symbols: [], sourceIds: [local!.id] }),
      { ...development({ symbols: [], sourceIds: [world!.id] }), area: 'elsewhere' },
      { ...development(), area: null },
      development({ symbols: [], sourceIds: [local!.id, world!.id] }),
    ] }
    expect(validateBrief(input, d).errors.join()).toMatch(/area/)
    expect(salvageBrief(input, d)?.developments.map(x => x.area)).toEqual(['local', 'global', 'holdings'])
    const wrong = answer([development({ area: 'global', symbols: [], sourceIds: [local!.id] })])
    expect(validateBrief(wrong, d).errors.join()).toMatch(/area/)
    expect(salvageBrief(wrong, d)?.developments[0]?.area).toBe('local')
  })

  it('keeps the first three per news area, two holdings and six overall', async () => {
    const d = await weekend()
    const list = (['local', 'local', 'local', 'local', 'holdings', 'holdings', 'holdings', 'global', 'global'] as const)
      .map((area, i) => development({ area, title: String(i), symbols: area === 'holdings' ? ['US.NVDA'] : [] }))
    expect(validateBrief(answer(list.slice(0, 4)), d).errors.join()).toMatch(/local/)
    expect(validateBrief(answer(list), d).errors.join()).toMatch(/holdings/)
    const saved = salvageBrief(answer(list), d)!
    expect(saved.developments.map(x => x.title)).toEqual(['0', '1', '2', '4', '5', '7'])
    expect(validateBrief(saved, d).errors).toEqual([])
  })

  it('does not invent a local section where the country is unsupported', async () => {
    const d = await dossier({}, { ...MORNING, timezone: 'Europe/London' })
    const input = answer([development({ area: 'local', symbols: [], sourceIds: ['data-investments'] })])
    expect(validateBrief(input, d).errors.join()).toMatch(/area/)
    expect(salvageBrief(input, d)?.developments).toEqual([])
  })

  it('removes null on weekdays and requests a correction for an assigned area', async () => {
    const d = await dossier()
    const input = { ...answer([]), developments: [{ ...development(), area: null }] }
    expect(validateBrief(input, d).content?.developments[0]).not.toHaveProperty('area')
    const invalid = { ...input, developments: [{ ...development(), area: 'city' }] }
    expect(validateBrief(invalid, d).errors.join()).toMatch(/area/)
    const bad = answer([development({ area: 'local' })])
    expect(validateBrief(bad, d).errors.join()).toMatch(/area/)
    expect(salvageBrief(bad, d)?.developments).toEqual([development()])
  })

  it('requires the story itself to name the company even when a macro search also returned it', async () => {
    const d = await weekend()
    const [other, named] = await d.book.add(['Fuel costs rise', 'Nvidia wins a contract'].map((title, i) =>
      ({ kind: 'news' as const, title, url: 'https://wire.example/' + i, excerpt: '', symbols: [], area: 'global' as const, macro: true })))
    const check = (id: string) => validateBrief(content({ calls: [call({ action: 'add', sourceIds: [id] })] }), d).errors
    expect(check(other!.id).join()).toMatch(/nothing about/)
    expect(check(named!.id)).toEqual([])
  })
})

describe('figures in the reason for a call', () => {
  const reason = 'Operating margin of 61.7% supports it.'
  it('names a figure the evidence lacks without failing the brief, and tells the reader', async () => {
    const d = await dossier()
    const input = content({ calls: [call({ reason })] })
    expect(validateBrief(input, d)).toMatchObject({ errors: [], unmatched: [expect.stringMatching(/US\.NVDA.*61\.7%/)] })
    const out = salvageBrief(input, d)!
    expect(out.calls).toEqual(input.calls)
    expect(out.headline).toBe(input.headline)
    expect(out.gaps).toContain('A figure in the reason for NVDA was not found in this brief\'s evidence: 61.7%.')
  })
  it('accepts figures from the valuation, the position, the plan and a cited source', async () => {
    const d = await dossier()
    const [story] = await d.book.add([{ kind: 'news', title: 'Chip demand rises 61.7%', url: 'https://a.com/1', excerpt: '', symbols: [] }])
    const errors = (over: Partial<Call>) => validateBrief(content({ calls: [call(over)] }), d).unmatched
    for (const fine of ['At 23 times forward earnings with a 28% margin it is fair.', 'Keep the 50% position after a 25% gain.']) expect(errors({ reason: fine }), fine).toEqual([])
    expect(errors({ reason, sourceIds: ['data-position-US.NVDA', story!.id] })).toEqual([])
  })
  it('does not judge when the analyst read more of a lookup than the evidence keeps', async () => {
    const d = await dossier()
    d.book.addData({ id: 'data-earnings_release-US.NVDA', title: 'T', url: '/research/US.NVDA', excerpt: 'x'.repeat(5_000), withoutAmounts: null, symbols: ['US.NVDA'], lookedUp: true })
    expect(validateBrief(content({ calls: [call({ reason })] }), d).unmatched).toEqual([])
  })
})
