import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NewsResult } from '../../server/lib/search'
import { plainIntroduction } from '../../server/lib/briefs/plain'
import { figureItems } from '../../server/lib/briefs/present'
import { figuresOf, gather, type BriefRequest, type GatherSources } from '../../server/lib/briefs/gather'
import type { BriefHistory } from '../../server/lib/briefs/gather'
import { MORNING, NOW, content, earnings, emptyHistory, fundamentals, investments, memoryEvidenceStore, netWorth, position, quietSources, tracked } from '../fixtures/briefs'

const run = (sources: Partial<GatherSources> = {}, brief: BriefRequest = MORNING, history: Partial<BriefHistory> = {}) =>
  gather(brief, { sources: quietSources(sources), evidence: memoryEvidenceStore(), history: emptyHistory(history), now: NOW })

const estimate = { period: '0y', period_end: null, eps_avg: null, eps_low: null, eps_high: null, year_ago_eps: null, analysts: null, revenue_avg: null, revenue_low: null, revenue_high: null, year_ago_revenue: null, revenue_growth: null, eps_trend: null, revisions: null }

const item = (title: string, url: string, published_date = '2026-12-18T10:00:00Z'): NewsResult => ({ title, url, content: `${title}. Details follow.`, published_date })

afterEach(() => { vi.useRealTimers() })

describe('gather', () => {
  it('reads fills once per live account and keeps the share counts out of searches', async () => {
    const fills = vi.fn<GatherSources['fills']>(async ({ acc_id }) => acc_id === '1' ? [
      { code: 'AAPL', side: 'SELL', qty: 2, fill_at: '2026-12-14T09:30:00' },
      { code: 'US.AAPL', side: 'BUY', qty: 5, fill_at: '2026-11-27T10:00:00' },
      { code: 'US.AAPL', side: 'SELL', qty: 50, fill_at: '2026-09-01T10:00:00' },
    ] : [{ code: 'US.AAPL', side: 'SELL', qty: 1, fill_at: '2026-12-14T14:10:00' }])
    const d = await run({ fills, investments: async () => investments([
      position('US.AAPL', { qty: 4.01 }), position('US.PLTR', { qty: 2 }), position('HK.00700', { qty: 100 }),
    ], { accounts: ['1', '2'] }) })
    expect(fills.mock.calls).toEqual(['1', '2'].map(acc_id => [{ acc_id, trd_env: 'REAL', start: '2026-09-19', end: '2026-12-18' }]))
    const apple = d.book.get('data-position-US.AAPL')!
    expect(apple.excerpt).toMatch(/bought 5 shares on 2026-11-27/i)
    expect(apple.excerpt).toMatch(/sold 3 shares on 2026-12-14/i)
    expect(apple.excerpt).not.toContain('2026-09-01')
    expect(apple.excerpt).toContain('a trim would sell 1 of 4.01 shares')
    expect(apple.withoutAmounts).not.toMatch(/shares|sold|bought|trim/)
    expect(d.book.get('data-position-US.PLTR')!.excerpt).toContain('too small to trim: the smallest sale is 1 of 2 shares')
    expect(d.book.get('data-position-HK.00700')!.excerpt).toContain('a sale closes the position')
  })

  it('does not turn an unreadable quantity into a claim that the owner never sold', async () => {
    const d = await run({ fills: async () => [{ code: 'US.AMZN', side: 'SELL', qty: 0, fill_at: '2026-12-14T09:30:00' }] })
    expect(d.positions.get('US.AMZN')?.facts.salesRead).toBe(false)
    expect(d.positions.get('US.NVDA')?.facts.salesRead).toBe(true)
    expect(d.gaps.join()).toMatch(/trade history.*AMZN/i)
    expect(d.book.get('data-position-US.AMZN')!.excerpt).not.toMatch(/no trades|no sales/i)
  })

  it('keeps a failed history or lot read visible', async () => {
    const d = await run({
      investments: async () => investments([position('HK.00700')], { unread_accounts: ['2'] }),
      fills: async ({ acc_id }) => { if (acc_id === '2') throw new Error('limit'); return [] },
      lotSize: async () => null,
    })
    expect(d.gaps.join()).toMatch(/trade history/i)
    expect(d.gaps.join()).toMatch(/lot size/i)
    expect(d.book.get('data-position-HK.00700')!.excerpt).not.toMatch(/no sales|no trades/i)
  })

  it('keeps investments and net worth as separate pieces of evidence', async () => {
    const d = await run()
    expect(d.gaps).toEqual([])
    expect(d.book.get('data-investments')!.excerpt).toMatch(/8,000 MYR/)
    expect(d.book.get('data-networth')!.excerpt).toMatch(/100,000 MYR/)
    expect(d.book.get('data-position-US.NVDA')).toBeDefined()
    expect(d.plan?.net_worth_total).toBe(100_000)
  })

  it('turns every failed read into a plain-language gap and still returns the rest', async () => {
    const down = async () => { throw new Error('ECONNREFUSED 10.0.0.1:5432') }
    const d = await run({
      investments: down, netWorth: down, planSettings: down, memories: down, macroNews: down, fedReleases: down,
    }, MORNING, { previousBriefs: down, openCalls: down, scorecard: down })
    expect(d.investments).toBeNull()
    const text = d.gaps.join('\n')
    for (const what of [/moomoo/i, /net worth/i, /plan/i, /market news/i, /Federal Reserve/i, /earlier briefs/i, /open calls/i, /track record/i, /saved facts/i]) expect(text).toMatch(what)
    expect(text).not.toMatch(/ECONNREFUSED|Error|10\.0/)
  })

  it('names the holdings whose own reads failed, in one line each', async () => {
    const d = await run({
      news: async ({ symbol }) => symbol === 'US.NVDA' ? { ticker: [], macro: [], contextual: [], error: 'x', failed: ['ticker'] } : { ticker: [], macro: [], contextual: [] },
      filings: async (symbol) => { if (symbol === 'US.AMZN') throw new Error('403'); return [] },
      earnings: async () => { throw new Error('429') },
    })
    expect(d.gaps).toContainEqual(expect.stringMatching(/^News.*NVDA/))
    expect(d.gaps).toContainEqual(expect.stringMatching(/filings.*AMZN/i))
    expect(d.gaps).toContainEqual(expect.stringMatching(/earnings.*NVDA, AMZN/i))
    expect(d.gaps).toHaveLength(3)
  })

  it('treats a read that never answers as a gap', async () => {
    vi.useFakeTimers()
    const pending = run({ investments: () => new Promise(() => {}) })
    await vi.advanceTimersByTimeAsync(120_000)
    const d = await pending
    expect(d.investments).toBeNull()
    expect(d.gaps.join()).toMatch(/moomoo/)
  })

  it('stops starting holding reads once its time is used up, and names what it skipped', async () => {
    vi.useFakeTimers()
    let started = 0
    const pending = run({
      investments: async () => investments(Array.from({ length: 20 }, (_, i) => position(`US.A${i}`))),
      news: () => { started++; return new Promise(() => {}) },
      filings: () => { started++; return new Promise(() => {}) },
      earnings: () => { started++; return new Promise(() => {}) },
    })
    await vi.advanceTimersByTimeAsync(180_000)
    const d = await pending
    expect(started).toBeLessThan(60)
    expect(d.gaps.join()).toMatch(/Earnings.*US\.?|Earnings dates and results could not be read for A0/)
  })

  it('rejects at once when its lease is lost, without waiting for the read in flight', async () => {
    const stop = new AbortController()
    const pending = gather(MORNING, { sources: quietSources({ investments: () => new Promise(() => {}) }), evidence: memoryEvidenceStore(), history: emptyHistory(), now: NOW, signal: stop.signal })
    stop.abort(new Error('lease lost'))
    await expect(pending).rejects.toThrow('lease lost')
  })

  it('says which account or quote is missing without showing account numbers', async () => {
    const d = await run({
      investments: async () => investments([position('US.NVDA'), position('MY.1155', { currency: 'MYR', prev_close: null, day_change_pct: null, day_change_value: null })], {
        unread_accounts: ['987654'], day_change_missing_symbols: ['MY.1155'], caveats: ['Account 987654 could not be read: boom.'],
      }),
    })
    const text = d.gaps.join('\n')
    expect(text).toMatch(/1 moomoo account could not be read/)
    expect(text).toMatch(/1155/)
    expect(text).toMatch(/filings.*US-listed/i)
    expect(text).not.toMatch(/987654|boom/)
  })

  it('says the holdings were not checked for news when moomoo cannot be read', async () => {
    const down = { investments: async () => { throw new Error('OpenD is down') } }
    const skipped = /News, filings, earnings and valuation were not checked/
    const d = await run(down)
    expect(d.gaps.filter(g => skipped.test(g))).toHaveLength(1)
    for (const gap of d.gaps) expect(gap.length).toBeLessThanOrEqual(160)
    const { gaps } = await run(down, { trigger: { symbol: 'US.NVDA', reason: 'NVDA filed an 8-K' } })
    expect(gaps.join()).not.toMatch(skipped)
    expect((await run()).gaps.join()).not.toMatch(skipped)
  })

  it('never runs more than four per-holding reads at once', async () => {
    let live = 0
    let peak = 0
    const slow = async () => {
      peak = Math.max(peak, ++live)
      await new Promise(r => setTimeout(r, 2))
      live--
      return []
    }
    await run({ investments: async () => investments(Array.from({ length: 12 }, (_, i) => position(`US.A${i}`))), filings: slow })
    expect(peak).toBe(4)
  })

  it('searches every holding for the morning brief, with deeper queries only for the biggest movers', async () => {
    const calls: Array<{ symbol: string; companyName?: string; angles: boolean }> = []
    await run({
      investments: async () => investments([position('US.NVDA', { day_change_pct: -6 }), position('US.AMZN', { day_change_pct: 0.1 })]),
      news: async (a) => { calls.push(a); return { ticker: [], macro: [], contextual: [] } },
    })
    expect(calls).toContainEqual({ symbol: 'US.NVDA', companyName: 'NVIDIA Corporation', angles: true })
    expect(calls).toContainEqual({ symbol: 'US.AMZN', companyName: 'Amazon.com, Inc.', angles: false })
  })

  it('keeps the focus holding’s own news and names only its missing sector and peer news', async () => {
    const story = item('Nvidia wins a new contract', 'https://a.com/contract')
    const d = await run({
      investments: async () => investments([position('US.NVDA', { day_change_pct: -6 })]),
      news: async () => ({ ticker: [story], macro: [], contextual: [], failed: ['contextual'] }),
    })
    expect(d.book.items()).toContainEqual(expect.objectContaining({ title: story.title }))
    expect(d.gaps).toEqual([expect.stringMatching(/^Sector and peer news.*NVDA/)])
  })

  it('looks only at the market of a market brief, and only at the symbol of an event', async () => {
    const seen: string[] = []
    const macro: string[] = []
    const sources: Partial<GatherSources> = {
      investments: async () => investments([position('US.NVDA'), position('HK.00700', { currency: 'HKD' })]),
      news: async (a) => { seen.push(a.symbol); return { ticker: [], macro: [], contextual: [] } },
      macroNews: async (m) => { macro.push(m); return { results: [], failed: false } },
    }
    await run(sources, { ...MORNING, kind: 'market_close', market: 'HK', localDate: '2026-12-18', trigger: null })
    expect(seen).toEqual(['HK.00700'])
    expect(macro).toEqual(['HK'])
    seen.length = 0
    await run(sources, { ...MORNING, kind: 'event', market: null, localDate: '2026-12-18', trigger: { symbol: 'US.NVDA', reason: 'down 8% on the day' } })
    expect(seen).toEqual(['US.NVDA'])
  })

  it('says so when a long list of holdings was not searched in full', async () => {
    const d = await run({ investments: async () => investments(Array.from({ length: 25 }, (_, i) => position(`US.A${i}`, { weight_pct: 25 - i }))) })
    expect(d.gaps.join()).toMatch(/20 of 25 holdings/)
  })

  it('drops old news and keeps undated news', async () => {
    const d = await run({ macroNews: async () => ({ results: [item('Fed cuts its policy rate by a quarter point', 'https://a.com/1'), item('An old market story from November', 'https://a.com/2', '2026-11-01T00:00:00Z'), item('A market story with no date given', 'https://a.com/3', '')], failed: false }) })
    expect(d.book.items().filter(i => i.kind === 'news').map(i => i.url)).toEqual(['https://a.com/1', 'https://a.com/3'])
  })

  it('reads the text of a short filing, and lists a long one for the analyst to open', async () => {
    const base = 'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/'
    const d = await run({
      filings: async s => s === 'US.NVDA'
        ? [{ accession: 'a', form: '8-K', filingDate: '2026-12-17', items: ['5.02'], url: `${base}a.htm` }, { accession: 'b', form: '10-Q', filingDate: '2026-12-16', items: [], url: `${base}b.htm` }]
        : [],
      filingText: async f => `Text of ${f.form}`,
    })
    const filings = d.book.items().filter(i => i.kind === 'filing')
    expect(filings.find(f => f.form === '8-K')!.excerpt).toContain('Text of 8-K')
    expect(filings.find(f => f.form === '10-Q')!.excerpt).toMatch(/read_filing/)
    expect(filings.map(f => [f.form, f.read])).toEqual([['8-K', true], ['10-Q', false]])
  })

  it('says so when the text of a filing could not be read', async () => {
    const d = await run({
      filings: async s => s === 'US.NVDA' ? [{ accession: 'a', form: '8-K', filingDate: '2026-12-17', items: [], url: 'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/a.htm' }] : [],
      filingText: async () => { throw new Error('503') },
    })
    expect(d.gaps.join()).toMatch(/text.*NVDA/i)
    expect(d.book.items().some(i => i.kind === 'filing')).toBe(true)
  })

  it('registers earnings only when a report is near or just out', async () => {
    const d = await run({
      earnings: async s => s === 'US.NVDA' ? earnings(s, { next_earnings_date: '2026-12-23' }) : earnings(s, { next_earnings_date: '2027-02-05' }),
    })
    expect(d.book.get('data-earnings-US.NVDA')!.excerpt).toMatch(/2026-12-23/)
    expect(d.book.get('data-earnings-US.AMZN')).toBeUndefined()
    expect(d.upcoming).toEqual([{ symbol: 'US.NVDA', date: '2026-12-23' }])
  })

  it('marks stories an earlier brief already reported', async () => {
    const url = 'https://a.com/1'
    const d = await run({ macroNews: async () => ({ results: [item('Fed cuts its policy rate by a quarter point', url)], failed: false }) }, MORNING, {
      previousBriefs: async () => [{
        kind: 'market_close', market: 'US', localDate: '2026-12-18', finishedAt: '2026-12-18T21:30:00Z',
        content: content({ developments: [{ title: 'Cut', evidence: 'reported', sourceIds: ['news-x'], meaning: 'm', counterpoint: 'c', symbols: [], isNew: true }] }),
        sources: [{ id: 'news-x', title: 'Fed cuts its policy rate by a quarter point', url, publisher: 'a.com', publishedAt: null, kind: 'news', firstSeenAt: '2026-12-18T12:00:00Z' }],
      }],
    })
    expect(d.book.items().find(i => i.url === url)!.reported).toBe(true)
  })

  it('does not present an unreachable tracker as a net worth of nothing', async () => {
    const d = await run({ netWorth: async () => netWorth([], { ghostfolio_status: 'failing', net_worth_total: null }) })
    expect(d.netWorth).toBeNull()
    expect(d.plan).toBeNull()
    expect(d.gaps.join()).toMatch(/net worth/i)
  })

  describe('what a holding is worth', () => {
    const excerpt = async (id: string, sources: Partial<GatherSources>) => (await run(sources)).book.get(id)?.excerpt

    it('uses trailing operating cash flow less capex even when Yahoo gives a positive levered figure', async () => {
      const text = await excerpt('data-valuation-US.AMZN', {
        fundamentals: async s => fundamentals(s, { free_cash_flow: 3.22e9 }),
        ttmCashflow: async s => s === 'US.AMZN' ? { fcf: -46.9e9, operating_cash_flow: 100e9, capex: 146.9e9, period_end: '2026-09-30', source: 'SEC EDGAR XBRL' } : null,
      })
      expect(text).toMatch(/free cash flow -46\.9B USD.*-4\.7%/)
      expect(text).not.toMatch(/3\.2B/)
    })

    it.each(['Banks - Regional', 'Insurance - Life', 'Mortgage Finance', 'Consumer Finance'])('omits cash flow and its yield even from missing figures for %s', async (industry) => {
      const d = await run({
        fundamentals: async s => fundamentals(s, { industry }),
        ttmCashflow: async s => s === 'US.NVDA' ? { fcf: 35e9, operating_cash_flow: 40e9, capex: 5e9, period_end: '2026-09-30', source: 'Yahoo Finance' } : null,
      })
      for (const symbol of ['US.NVDA', 'US.AMZN']) {
        const text = d.book.get(`data-valuation-${symbol}`)!.excerpt
        expect(text).toContain('27.0 trailing')
        expect(text).not.toMatch(/free cash flow|35B|of the market value/i)
      }
    })

    it.each(['Credit Services', 'Financial Data & Stock Exchanges', 'Asset Management'])('keeps cash flow and its yield for %s', async (industry) => {
      const text = await excerpt('data-valuation-US.NVDA', {
        fundamentals: async s => fundamentals(s, { industry }),
        ttmCashflow: async () => ({ fcf: 35e9, operating_cash_flow: 40e9, capex: 5e9, period_end: '2026-09-30', source: 'Yahoo Finance' }),
      })
      expect(text).toMatch(/free cash flow 35B USD.*3\.5%/)
    })

    it('keeps the other figures without a cash yield when the trailing read times out', async () => {
      vi.useFakeTimers()
      const ttmCashflow = vi.fn(() => new Promise<never>(() => {}))
      const pending = gather(MORNING, {
        sources: quietSources({ ttmCashflow }), evidence: memoryEvidenceStore(), history: emptyHistory(), now: NOW, deadline: Date.now() + 500,
      })
      await vi.advanceTimersByTimeAsync(500)
      const d = await pending
      expect(ttmCashflow).toHaveBeenCalledWith('US.NVDA')
      const text = d.book.get('data-valuation-US.NVDA')!.excerpt
      expect(text).toMatch(/27\.0 trailing.*Not available: free cash flow/)
      expect(text).not.toMatch(/35B|of the market value/)
    })

    it.each(['US.MSFT', ''])('treats a valuation returned for "%s" as missing', async (symbol) => {
      const d = await run({ fundamentals: async () => fundamentals(symbol) })
      expect(d.book.get('data-valuation-US.NVDA')).toBeUndefined()
      expect(d.gaps.join()).toMatch(/valuation.*NVDA/i)
    })

    it('does not treat a currency pair as a company valuation', async () => {
      const d = await run({ fundamentals: async s => fundamentals(s, { quote_type: 'CURRENCY' }) })
      expect(d.book.get('data-valuation-US.NVDA')).toBeUndefined()
      expect(d.gaps.join()).toMatch(/valuation.*NVDA/i)
    })

    it.each(['EQUITY', 'ETF'])('registers no evidence when a %s valuation has no usable figure', async (quote_type) => {
      const d = await run({
        fundamentals: async s => fundamentals(s, {
          quote_type, pe_ratio: null, forward_pe: null, revenue_growth: null, earnings_growth: null, profit_margin: null,
          operating_margin: null, free_cash_flow: null, debt_to_equity: null, fifty_two_week_high: null, fifty_two_week_low: null,
        }),
        ttmCashflow: async () => null,
      })
      expect(d.book.get('data-valuation-US.NVDA')).toBeUndefined()
      expect(d.gaps.join()).toMatch(/valuation.*NVDA/i)
    })

    it.each([null, 'HKD'])('omits the range and yield for unknown or incompatible currencies (%s)', async currency => {
      const text = await excerpt('data-valuation-US.NVDA', {
        investments: async () => investments([position('US.NVDA', { currency: currency ? 'USD' : null })]),
        fundamentals: async s => fundamentals(s, { currency, financial_currency: currency ? 'USD' : null }),
        ttmCashflow: async () => ({ fcf: 35e9, operating_cash_flow: 40e9, capex: 5e9, period_end: '2026-09-30', source: 'Yahoo Finance' }),
      })
      expect(text).toContain('free cash flow 35B')
      expect(text).not.toMatch(/52-week|of the market value/)
    })

    it('omits the cash yield if the statements use a different currency', async () => {
      const text = await excerpt('data-valuation-US.NVDA', {
        fundamentals: async s => fundamentals(s, { financial_currency: 'HKD' }),
        ttmCashflow: async () => ({ fcf: 35e9, operating_cash_flow: 40e9, capex: 5e9, period_end: '2026-09-30', source: 'SEC EDGAR XBRL' }),
      })
      expect(text).not.toMatch(/of the market value/)
    })

    it.each([45, 130])('omits a stale range when the quote is %s', async last_price => {
      const text = await excerpt('data-valuation-US.NVDA', { investments: async () => investments([position('US.NVDA', { last_price })]) })
      expect(text).not.toMatch(/52-week/)
    })

    it('names trailing and forecast losses and negative equity', async () => {
      const text = await excerpt('data-valuation-US.NVDA', { fundamentals: async s => fundamentals(s, { pe_ratio: -10, forward_pe: -5, debt_to_equity: -40 }) })
      expect(text).toMatch(/trailing loss.*(forecast|forward|expected) loss.*negative equity/i)
      expect(text).not.toMatch(/-10\.0|-5\.0|-40%/)
    })

    it.each([[-2, -1], [-1, 1], [1, -1]])('names a loss when the estimate went from %s to %s', async (d90, current) => {
      const text = await excerpt('data-valuation-US.NVDA', {
        earnings: async s => earnings(s, { current_year: { ...estimate, eps_trend: { current, d7: null, d30: null, d60: null, d90 } } }),
      })
      expect(text).toMatch(/loss/)
      expect(text).not.toMatch(/% in 90 days/)
    })

    it('marks a debate stale one millisecond after seven days', async () => {
      const debate = (extra: number) => async () => ({ runId: 'r', rating: 'buy', cappedFrom: null, ownerVerdict: null, finishedAt: new Date(NOW.getTime() - 7 * 86_400_000 - extra).toISOString() })
      expect(await excerpt('data-debate-US.NVDA', { debate: debate(0) })).not.toMatch(/older than seven days/i)
      expect(await excerpt('data-debate-US.NVDA', { debate: debate(1) })).toMatch(/older than seven days/i)
    })

    it('gives every holding its valuation, growth, quality and place in the year\'s range', async () => {
      const text = await excerpt('data-valuation-US.NVDA', {
        ttmCashflow: async () => ({ fcf: 35e9, operating_cash_flow: 40e9, capex: 5e9, period_end: '2026-09-30', source: 'Yahoo Finance' }),
        fundamentals: async s => fundamentals(s, { pe_ratio: 60, forward_pe: 45, fifty_two_week_low: 50, fifty_two_week_high: 150 }),
        earnings: async s => earnings(s, { current_year: { ...estimate, eps_avg: 4.4, eps_trend: { current: 4.4, d7: 4.4, d30: 4.2, d60: 4.1, d90: 4 }, revisions: { up_7d: 1, up_30d: 12, down_7d: 0, down_30d: 3 } } }),
      })
      for (const part of [/60\.0 trailing.*45\.0 forward/, /revenue \+12\.0%/i, /earnings \+14\.0%/i, /net margin 22\.0%/i, /free cash flow 35B USD.*3\.5%/i, /debt.*40%/i, /50% of the way/, /\+10\.0% in 90 days/, /12 raised, 3 cut/]) expect(text).toMatch(part)
    })

    it('names what is missing instead of leaving it out', async () => {
      const text = await excerpt('data-valuation-US.NVDA', { fundamentals: async s => fundamentals(s, { forward_pe: null, free_cash_flow: null }) })
      expect(text).toMatch(/not available: forward P\/E, free cash flow/i)
    })

    it('calls a fund a fund, with only what applies to one', async () => {
      const text = await excerpt('data-valuation-US.NVDA', { fundamentals: async s => fundamentals(s, { quote_type: 'ETF', pe_ratio: 22, forward_pe: null, revenue_growth: null, free_cash_flow: null }) })
      expect(text).toMatch(/is a fund/)
      expect(text).toMatch(/22\.0/)
      expect(text).toMatch(/60% of the way/)
      expect(text).not.toMatch(/revenue|not available/i)
    })

    it('shows the latest debate, and marks one older than seven days', async () => {
      const debate = (finishedAt: string) => async () => ({ runId: 'r1', rating: 'reduce', cappedFrom: null, ownerVerdict: 'trim' as const, finishedAt })
      const recent = await excerpt('data-debate-US.NVDA', { debate: debate('2026-12-15T10:00:00Z') })
      expect(recent).toMatch(/reduce.*trim/s)
      expect(recent).toMatch(/2026-12-15.*3 days ago/)
      expect(recent).not.toMatch(/older than seven days/i)
      expect(await excerpt('data-debate-US.NVDA', { debate: debate('2026-12-01T10:00:00Z') })).toMatch(/older than seven days/i)
    })

    it('turns a failed read into a gap, and no debate into nothing', async () => {
      const d = await run({ fundamentals: async () => { throw new Error('429') }, debate: async () => { throw new Error('db') } })
      expect(d.gaps).toEqual([expect.stringMatching(/valuation.*NVDA, AMZN/i), expect.stringMatching(/debate.*NVDA, AMZN/i)])
      expect((await run()).book.get('data-debate-US.NVDA')).toBeUndefined()
    })

    it('holds none of the owner\'s amounts, so the investigation may read it', async () => {
      const item = (await run()).book.get('data-valuation-US.NVDA')!
      expect(item.withoutAmounts).toBe(item.excerpt)
      expect(item.excerpt).not.toMatch(/1,000|4,000/)
    })
  })

  it('withholds the aggregate when an account could not be read', async () => {
    const d = await run({ investments: async () => investments([position('US.UP', { day_change_pct: 10 })], {
      unread_accounts: ['unread'], total_day_change_pct: 10, total_day_change_reporting: 40,
    }) })
    expect(d.book.get('data-investments')?.excerpt).toContain('since the previous close unknown')
    const intro = plainIntroduction(d, [])
    expect(intro.headline).not.toContain('10.00%')
    expect(intro.summary).not.toContain('together')
    expect(figureItems(figuresOf(d)).map(f => f.label)).toEqual(['US.UP'])
  })

  it('says how much of the portfolio a partial aggregate covers, everywhere it is shown', async () => {
    const d = await run({ investments: async () => investments([position('US.UP', { day_change_pct: 10 })], {
      day_change_missing_symbols: ['MY.1066'], day_change_coverage_pct: 92.6, total_day_change_pct: 10, total_day_change_reporting: 40,
    }) })
    expect(d.book.get('data-investments')?.excerpt).toContain('that move covers 93% of value')
    const intro = plainIntroduction({ ...d, brief: { ...d.brief, kind: 'market_close' } }, [])
    expect(intro.headline).toContain('+10.00% since the previous close (covers 93% of value)')
    expect(intro.summary).toContain('(covers 93% of value)')
    expect(figureItems(figuresOf(d))[0]?.value).toMatch(/^\+10\.00% \(.*40\), covers 93% of value$/)
  })

  it('withholds points for every holding when one currency has no usable weight', async () => {
    const d = await run({ investments: async () => investments([
      position('US.UP', { market_value: 50, day_change_value: 25 }),
      position('HK.00005', { currency: 'HKD', market_value: 0, day_change_value: -200 }),
    ]) })
    expect(d.movers).toEqual([{ symbol: 'US.UP', changePct: 100, contributionPct: null }, { symbol: 'HK.00005', changePct: -100, contributionPct: null }])
  })

  it('withholds points even when the holding missing a previous close has no move to show', async () => {
    const d = await run({ investments: async () => investments([position('US.UP', { day_change_pct: 10 }), position('US.A', { prev_close: null })]) })
    expect(d.movers).toEqual([{ symbol: 'US.UP', changePct: 10, contributionPct: null }])
  })

  it('counts a holding that fell to nothing in what moved the total', async () => {
    const d = await run({ investments: async () => investments([
      position('US.UP', { market_value: 2000, day_change_value: 1000, day_change_pct: 100 }),
      position('US.ZERO', { last_price: 0, market_value: 0, day_change_value: -1000, day_change_pct: -100 }),
    ]) })
    expect(d.movers).toEqual([{ symbol: 'US.UP', changePct: 100, contributionPct: expect.closeTo(50) }, { symbol: 'US.ZERO', changePct: -100, contributionPct: expect.closeTo(-50) }])
  })

  it('says so when market news was only partly read', async () => {
    const d = await run({ macroNews: async () => ({ results: [item('Fed cuts its policy rate by a quarter point', 'https://a.com/1')], failed: false, partial: true }) })
    expect(d.gaps).toEqual([expect.stringMatching(/market news for US.*partly/i)])
  })

  it('starts no filing text after its time is up, even inside one holding', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    let texts = 0
    const pending = gather(MORNING, {
      sources: quietSources({
        investments: async () => investments([position('US.NVDA')]),
        filings: async () => Array.from({ length: 6 }, (_, i) => ({ accession: String(i), form: '8-K', filingDate: '2026-12-17', items: [], url: `https://www.sec.gov/Archives/edgar/data/1/00000000012600000${i}/a.htm` })),
        filingText: () => { texts++; return new Promise(() => {}) },
      }),
      evidence: memoryEvidenceStore(), history: emptyHistory(), now: NOW, deadline: 60_000,
    })
    await vi.advanceTimersByTimeAsync(60_000)
    const d = await pending
    expect(texts).toBeLessThanOrEqual(3)
    expect(d.gaps.join()).toMatch(/text of a new filing.*NVDA/i)
    expect(d.book.items().filter(i => i.kind === 'filing')).toHaveLength(6)
  })

  it('ranks movers by what they did to the investments, not by percent alone', async () => {
    const d = await run({ investments: async () => investments([
      position('US.TINY', { weight_pct: 1, market_value: 110, day_change_value: 10, day_change_pct: 10 }),
      position('US.BIG', { weight_pct: 99, market_value: 10_890, day_change_value: -222, day_change_pct: -2 }),
    ]) })
    expect(d.movers.map(m => m.symbol)).toEqual(['US.BIG', 'US.TINY'])
  })

  it('measures a contribution against the value at the previous close', async () => {
    const d = await run({ investments: async () => investments([
      position('US.UP', { weight_pct: 200 / 3, market_value: 2000, day_change_value: 1000, day_change_pct: 100 }),
      position('HK.00005', { currency: 'HKD', weight_pct: 100 / 3, market_value: 7800, day_change_value: 0, day_change_pct: 0 }),
    ]) })
    expect(d.movers).toEqual([{ symbol: 'US.UP', changePct: 100, contributionPct: expect.closeTo(50) }])
  })

  it('leaves a contribution unknown when there is no exchange rate', async () => {
    const d = await run({ investments: async () => investments([position('US.UP', { weight_pct: null, day_change_value: 100, day_change_pct: 10 })], { total_market_value_reporting: null }) })
    expect(d.movers).toEqual([{ symbol: 'US.UP', changePct: 10, contributionPct: null }])
  })

  it('withholds the allocation when the tracker answered without its holdings', async () => {
    const d = await run({ netWorth: async () => netWorth([], { positions_unavailable: true }) })
    expect(d.book.get('data-networth')).toBeDefined()
    expect(d.plan).toBeNull()
    expect(d.book.get('data-plan')).toBeUndefined()
    expect(d.gaps).toEqual([expect.stringMatching(/allocation/i)])
  })

  it('treats the lock list as unknown, not as the default one, when settings cannot be read', async () => {
    const d = await run({ planSettings: async () => { throw new Error('down') } })
    expect(d.lockedSymbols).toBeNull()
    expect(d.gaps.join()).toMatch(/locked.*no holding/i)
  })

  it('uses one spelling for a listing, however each source writes it', async () => {
    const d = await run({
      investments: async () => investments([position('HK.0700', { currency: 'HKD' })]),
      netWorth: async () => netWorth([tracked('0700.HK', { name: 'Tencent Holdings Ltd' })]),
    }, MORNING, { openCalls: async () => [{ symbol: '0700.HK', action: 'hold', confidence: 50, reason: 'r', invalidation: 'i', priceAtCall: 1, currency: 'HKD', createdAt: '2026-12-01T00:00:00Z' }] })
    expect(d.investments!.positions[0]!.symbol).toBe('HK.00700')
    expect([...d.quotes.keys()]).toEqual(['HK.00700'])
    expect(d.openCalls[0]!.symbol).toBe('HK.00700')
    expect(d.names.get('HK.00700')).toBe('Tencent Holdings Ltd')
  })
})

describe('weekend headlines', () => {
  it('uses the local date for morning briefs alone, and only requests local feeds where available', async () => {
    const headlines = vi.fn<GatherSources['headlines']>(async () => ({ results: [], failed: false }))
    for (const localDate of ['2026-12-18', '2026-12-21']) await run({ headlines }, { ...MORNING, localDate })
    await run({ headlines }, { ...MORNING, kind: 'event' })
    expect(headlines).not.toHaveBeenCalled()
    await run({ headlines })
    expect(headlines.mock.calls.map(([area]) => area).sort()).toEqual(['global', 'local'])
    headlines.mockClear()
    const d = await run({ headlines }, { ...MORNING, localDate: '2026-12-20', timezone: 'Asia/Tokyo' })
    expect(headlines.mock.calls.map(([area]) => area)).toEqual(['global'])
    expect(d.gaps).toEqual([])
  })

  it('reports failed and timed out areas within the news budget', async () => {
    vi.useFakeTimers()
    const pending = run({ headlines: async area => area === 'global' ? new Promise(() => {}) : { results: [], failed: true } })
    await vi.advanceTimersByTimeAsync(25_000)
    expect((await pending).gaps).toEqual(expect.arrayContaining([expect.stringMatching(/global news/i), expect.stringMatching(/local news/i)]))
  })

  it('keeps only dated headlines from the last two days and never turns a copy into macro evidence', async () => {
    const fresh = item('New tolls on major roads', 'https://wire.example/tolls')
    const d = await run({
      headlines: async area => ({ failed: false, results: area === 'global' ? [] : [
        fresh, item('Undated', 'https://wire.example/a', ''), item('Old', 'https://wire.example/b', '2026-12-16T23:29Z'),
      ] }),
      macroNews: async () => ({ failed: false, results: [fresh] }),
    })
    expect(d.book.items().filter(i => i.kind === 'news')).toMatchObject([{ area: 'local', macro: false }])
  })
})
