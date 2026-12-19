import { describe, expect, it } from 'vitest'
import { EvidenceBook, canonicalUrl, parseWhen, type EvidenceStore, type RawEvidence } from '../../server/lib/briefs/evidence'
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

  it('registers app data under a readable id without storing it', async () => {
    const store = memoryEvidenceStore()
    const b = book(store)
    b.addData({ id: 'data-position-US.NVDA', title: 'NVDA position', url: '/research/US.NVDA', excerpt: 'x', symbols: ['US.NVDA'] })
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
