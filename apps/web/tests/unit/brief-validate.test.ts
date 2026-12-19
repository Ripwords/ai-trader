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
const development = (over: Partial<Development> = {}): Development => ({ title: 'T', evidence: 'reported', sourceIds: ['data-investments'], meaning: 'M', counterpoint: 'C', symbols: ['US.NVDA'], isNew: true, ...over })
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
    const r = validateBrief(content({ calls: [call({ symbol: 'nvda' }), call({ symbol: '0700.HK' })] }), d)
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
    expect(errors({ symbol: 'US.AMD', action: 'buy' })).toEqual([])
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
    const wrong = ['The stock trades at $150.', 'It closed at US$1,000.50 and has room.', 'At a share price of $12 it is cheap.']
    for (const reason of wrong) expect(await errorsFor({ calls: [call({ reason })] }), reason).toEqual([expect.stringMatching(/price/)])
    const fine = ['The stock trades at $101.20.', 'Capex is now $50 billion.', 'It is now $5.5bn a quarter.', 'The offer is $150 a share.', 'It trades at 30 times earnings.']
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

  it('carries every gathered gap into the brief, whatever the model wrote', async () => {
    const d = await dossier({ fedReleases: async () => { throw new Error('down') } })
    const r = validateBrief(content({ gaps: ['My own lookup failed.'] }), d)
    expect(r.content!.gaps).toEqual([expect.stringMatching(/Federal Reserve/), 'My own lookup failed.'])
  })
})
