import { describe, expect, it, vi } from 'vitest'
import { EvidenceBook, canonicalUrl, parseWhen, toBriefSource, type EvidenceStore, type RawEvidence } from '../../server/lib/briefs/evidence'
import { NOW, memoryEvidenceStore } from '../fixtures/briefs'

const LEAD = 'Nvidia said on Thursday that export licences for its H20 chips were approved, easing a block that had cost it billions in China sales this year.'
const story = (over: Partial<RawEvidence> = {}): RawEvidence => ({
  kind: 'news', title: 'Nvidia wins approval to resume H20 chip sales to China', url: 'https://www.reuters.com/tech/nvidia-h20',
  excerpt: LEAD, symbols: ['US.NVDA'], publishedAt: '2026-12-18T10:00:00Z', ...over,
})
const book = (store: EvidenceStore = memoryEvidenceStore(), over: Partial<ConstructorParameters<typeof EvidenceBook>[0]> = {}) =>
  new EvidenceBook({ store, now: NOW, cited: [], ...over })

describe('canonicalUrl', () => {
  it('drops tracking, fragments and trailing slashes so one page has one address', () => {
    expect(canonicalUrl('http://WWW.Reuters.com/tech/nvidia-h20/?utm_source=x&b=2&fbclid=1&a=1#top')).toBe('https://www.reuters.com/tech/nvidia-h20?a=1&b=2')
  })
  it('refuses anything that is not a web page, and strips credentials', () => {
    expect(canonicalUrl('javascript:alert(1)')).toBeNull()
    expect(canonicalUrl('not a url')).toBeNull()
    expect(canonicalUrl('https://user:pw@a.com/x')).toBe('https://a.com/x')
  })
})

describe('parseWhen', () => {
  it('reads ISO, zoneless and relative times, and never invents one', () => {
    expect(parseWhen('2026-12-18T10:00:00+08:00', NOW)).toBe('2026-12-18T02:00:00.000Z')
    expect(parseWhen('2026-12-18T10:00:00', NOW)).toBe('2026-12-18T10:00:00.000Z')
    expect(parseWhen('3 hours ago', NOW)).toBe('2026-12-18T20:30:00.000Z')
    expect(parseWhen('recently', NOW)).toBeNull()
    expect(parseWhen(undefined, NOW)).toBeNull()
    expect(parseWhen('2031-01-01T00:00:00Z', NOW)).toBeNull()
  })
})

describe('EvidenceBook', () => {
  it('folds syndicated copies of one story into one item and counts them', async () => {
    const b = book()
    const added = await b.add([
      story(),
      story({ title: 'Nvidia wins approval to resume H20 chip sales to China - Yahoo Finance', url: 'https://finance.yahoo.com/news/1' }),
      story({ title: 'NVIDIA wins approval to resume H20 chip sales to China | CNBC', url: 'https://cnbc.com/2', excerpt: 'Short blurb.' }),
      story({ title: 'Nvidia gets approval to resume selling H20 chips to China', url: 'https://example.com/3' }),
      story({ url: 'https://www.reuters.com/tech/nvidia-h20?utm_medium=rss', symbols: ['US.AMD'] }),
    ])
    expect(b.items()).toHaveLength(1)
    expect(new Set(added.map(a => a?.id)).size).toBe(1)
    expect(b.items()[0]).toMatchObject({ copies: 4, symbols: ['US.NVDA', 'US.AMD'], publisher: 'reuters.com' })
  })

  it.each([['NVDA +8%', 'NVDA -8%'], ['NVDA +8%', 'NVDA +9%'], ['EPS:+$2', 'EPS:-$2'], ['NVDA Q2 EPS +$2', 'NVDA Q2 EPS -$2'], ['NVDA +$2', 'NVDA −$2']])('separates %s and %s at the same address', async (first, second) => {
    const b = book()
    const [a, z] = await b.add([story({ title: first, excerpt: 'First' }), story({ title: second, excerpt: 'Longer update' })])
    expect(a!.id).not.toBe(z!.id)
    expect(a!.excerpt).toBe('First')
    const [later] = await book(memoryEvidenceStore(), { cited: [toBriefSource(a!)] }).add([story({ title: second })])
    expect(later!.reported).toBe(false)
  })

  it('keeps different stories apart, even from one template', async () => {
    const b = book()
    await b.add([
      story(),
      story({ title: 'Nvidia shares fall 3% after export ruling on H20 chips to China', url: 'https://a.com/1' }),
      story({ title: 'Nvidia shares fall 5% after export ruling on H20 chips to China', url: 'https://a.com/2' }),
      story({ title: 'Stock market today: Dow, S&P 500 and Nasdaq close mixed', url: 'https://b.com/1', excerpt: 'x', publishedAt: '2026-12-18T21:00:00Z' }),
      story({ title: 'Stock market today: Dow, S&P 500 and Nasdaq close mixed', url: 'https://b.com/2', excerpt: 'y', publishedAt: '2026-12-11T21:00:00Z' }),
    ])
    expect(b.items()).toHaveLength(5)
  })

  it('strips only a publisher from a headline, never a clause that changes its meaning', async () => {
    const b = book()
    await b.add([
      story({ title: 'Company updates full year forecast — raises by 5%', url: 'https://a.com/1', excerpt: 'The company raised its forecast.' }),
      story({ title: 'Company updates full year forecast — cuts by 25%', url: 'https://b.com/2', excerpt: 'The company cut its forecast by far more than anybody had expected it to.' }),
      story({ title: 'Company updates full year forecast — raises by 5% | The Wall Street Journal', url: 'https://wsj.com/3', excerpt: 'Short.' }),
    ])
    expect(b.items().map(i => [i.title, i.copies])).toEqual([['Company updates full year forecast — raises by 5%', 2], ['Company updates full year forecast — cuts by 25%', 1]])
  })

  it('never puts the words of one article under the link of another', async () => {
    const b = book()
    await b.add([story({ excerpt: 'Short lead.' }), story({ url: 'https://other.com/2', excerpt: 'A much longer text from somebody else, who adds a claim of their own.' })])
    expect(b.items()).toHaveLength(1)
    expect(b.items()[0]).toMatchObject({ url: 'https://www.reuters.com/tech/nvidia-h20', excerpt: 'Short lead.', copies: 2 })
  })

  it('keeps the first publisher\'s text when another outlet\'s copy of the story is read again', async () => {
    const b = book()
    await b.add([story({ excerpt: 'Forecast raised by 5%.' }), story({ url: 'https://other.com/2', excerpt: 'Short.' })])
    await b.add([story({ url: 'https://other.com/2', excerpt: 'A much longer text at the other address, which now says the forecast was cut by 25%.' })])
    expect(b.items()).toHaveLength(1)
    expect(b.items()[0]).toMatchObject({ url: 'https://www.reuters.com/tech/nvidia-h20', excerpt: 'Forecast raised by 5%.' })
  })

  it('keeps stories apart when a headline number or its sign differs, even at one address', async () => {
    const b = book()
    const title = (n: string) => `Nvidia shares move ${n} after the ruling on chips for China`
    await b.add([
      story({ title: title('+8%'), url: 'https://a.com/1' }),
      story({ title: title('-8%'), url: 'https://b.com/2' }),
      story({ title: title('+3%'), url: 'https://a.com/1' }),
    ])
    expect(b.items().map(i => [i.title, i.copies])).toEqual([[title('+8%'), 1], [title('-8%'), 1], [title('+3%'), 1]])
    const later = book(memoryEvidenceStore(), { cited: b.items().map(toBriefSource) })
    const [changed] = await later.add([story({ title: title('-30%'), url: 'https://a.com/1' })])
    expect(changed!.reported).toBe(false)
  })

  it('recognises the copies of a reported story in a later brief', async () => {
    const rewrite = story({ title: 'Nvidia gets approval to resume selling H20 chips to China', url: 'https://example.com/3' })
    const first = book()
    await first.add([story(), rewrite])
    const cited = first.items().map(toBriefSource)
    const [again] = await book(memoryEvidenceStore(), { cited }).add([rewrite])
    expect(again!.reported).toBe(true)
    const [moved] = await book(memoryEvidenceStore(), { cited }).add([{ ...rewrite, url: 'https://mirror.com/9' }])
    expect(moved!.reported).toBe(true)
  })

  it('caps what one item may hold', async () => {
    const b = book()
    await b.add([story({ excerpt: 'x'.repeat(50_000) }), story({ kind: 'filing', url: 'https://www.sec.gov/a', excerpt: 'x'.repeat(50_000) })])
    const [news, filing] = b.items()
    expect(news!.excerpt.length).toBeLessThanOrEqual(1_000)
    expect(filing!.excerpt.length).toBeLessThanOrEqual(6_000)
  })

  it('takes nothing more once it is frozen, even from a lookup already under way', async () => {
    let answer: (seen: Map<string, Date>) => void = () => {}
    const b = book({ touch: items => new Promise((resolve) => { answer = () => resolve(new Map(items.map(i => [i.fingerprint, new Date(0)]))) }) })
    const pending = b.add([story()])
    b.freeze()
    answer(new Map())
    await pending
    expect(b.items()[0]!.firstSeenAt).toBe(NOW.toISOString())
    expect(await b.add([story({ title: 'Amazon raises its 2027 capital spending plan again', url: 'https://a.com/9' })])).toEqual([null])
    expect(b.items()).toHaveLength(1)
  })

  it('never folds a filing into the news about it', async () => {
    const b = book()
    await b.add([story(), story({ kind: 'filing', url: 'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/a.htm' })])
    expect(b.items().map(i => i.kind)).toEqual(['news', 'filing'])
  })

  it('gives a story the same id and its original first-seen time in a later brief, whichever copy is found', async () => {
    const store = memoryEvidenceStore()
    const first = book(store, { now: new Date('2026-12-18T12:00:00Z') })
    await first.add([story(), story({ title: 'Nvidia gets approval to resume selling H20 chips to China', url: 'https://example.com/3' })])
    const later = book(store)
    const [again] = await later.add([story({ title: 'Nvidia gets approval to resume selling H20 chips to China', url: 'https://example.com/3' })])
    expect(again!.firstSeenAt).toBe('2026-12-18T12:00:00.000Z')
    const same = book(store)
    await same.add([story()])
    expect(same.items()[0]!.id).toBe(first.items()[0]!.id)
  })

  it('marks a story an earlier brief already cited', async () => {
    const b = book(memoryEvidenceStore(), { cited: [{ title: 'Nvidia wins approval to resume H20 chip sales to China', url: 'https://other.com/z', publishedAt: '2026-12-18T09:00:00Z' }] })
    const [old, fresh] = await b.add([story(), story({ title: 'Amazon raises its 2027 capital spending plan again', url: 'https://a.com/9' })])
    expect(old!.reported).toBe(true)
    expect(fresh!.reported).toBe(false)
  })

  it('still works when the store is down, and says novelty is unknown', async () => {
    const b = book({ touch: async () => { throw new Error('db down') } })
    const [item] = await b.add([story()])
    expect(item!.firstSeenAt).toBe(NOW.toISOString())
    expect(b.noveltyUnknown).toBe(true)
  })

  it('keeps the first text of a short headline whose number changed, rather than swapping it under the same id', async () => {
    const b = book()
    await b.add([story({ title: 'Shares fall 3%', url: 'https://a.com/1', excerpt: 'Three.' }), story({ title: 'Shares fall 9%', url: 'https://a.com/1', excerpt: 'Nine.' })])
    expect(b.items().map(i => i.excerpt)).toEqual(['Three.'])
  })

  it('waits only so long for a store that never answers, and asks it once', async () => {
    vi.useFakeTimers()
    const touch = vi.fn(() => new Promise<never>(() => {}))
    const b = book({ touch })
    const pending = b.add([story()])
    await vi.advanceTimersByTimeAsync(10_000)
    await pending
    expect(b.noveltyUnknown).toBe(true)
    await b.add([story({ title: 'Amazon raises its 2027 capital spending plan again', url: 'https://a.com/9' })])
    expect(touch).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })

  it('registers app data under a readable id without storing it', async () => {
    const store = memoryEvidenceStore()
    const b = book(store)
    b.addData({ id: 'data-position-US.NVDA', title: 'NVDA position', url: '/research/US.NVDA', excerpt: 'x', symbols: ['US.NVDA'], withoutAmounts: null })
    expect(b.get('data-position-US.NVDA')).toMatchObject({ kind: 'data', publisher: null })
    expect(store.rows.size).toBe(0)
  })

  it('limits stories, not copies, so one repeated story cannot crowd out the rest', async () => {
    const b = book()
    await b.add([
      ...Array.from({ length: 6 }, (_, i) => story({ url: `https://copy${i}.com/x` })),
      story({ title: 'Amazon raises its 2027 capital spending plan again', url: 'https://a.com/9', excerpt: 'Amazon.' }),
      story({ title: 'Microsoft signs a ten year nuclear power agreement', url: 'https://a.com/10', excerpt: 'Microsoft.' }),
      story({ url: 'https://late-copy.com/x' }),
    ], 2)
    expect(b.items().map(i => i.copies)).toEqual([7, 1])
  })

  it('drops evidence with no usable address', async () => {
    const b = book()
    expect(await b.add([story({ url: 'javascript:alert(1)' })])).toEqual([null])
    expect(b.items()).toEqual([])
  })
})
