import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NewsResult } from '../../server/lib/search'
import { gather, type BriefRequest, type GatherSources } from '../../server/lib/briefs/gather'
import type { BriefHistory } from '../../server/lib/briefs/gather'
import { MORNING, NOW, content, earnings, emptyHistory, investments, memoryEvidenceStore, netWorth, position, quietSources, tracked } from '../fixtures/briefs'

const run = (sources: Partial<GatherSources> = {}, brief: BriefRequest = MORNING, history: Partial<BriefHistory> = {}) =>
  gather(brief, { sources: quietSources(sources), evidence: memoryEvidenceStore(), history: emptyHistory(history), now: NOW })

const item = (title: string, url: string, published_date = '2026-12-18T10:00:00Z'): NewsResult => ({ title, url, content: `${title}. Details follow.`, published_date })

afterEach(() => { vi.useRealTimers() })

describe('gather', () => {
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
