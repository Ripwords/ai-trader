import { createHash } from 'node:crypto'
import type { BriefSource } from '../../../types/briefs'

export interface RawEvidence {
  kind: BriefSource['kind']
  title: string
  url: string
  excerpt: string
  symbols: string[]
  publisher?: string | null
  publishedAt?: string | null
  /** The SEC form, for a filing. */
  form?: string
}

/** One row of the evidence table: one copy of a story, keyed by `fingerprint`. */
export interface EvidenceRecord {
  fingerprint: string
  title: string
  url: string
  publisher: string | null
  kind: BriefSource['kind']
  symbols: string[]
  publishedAt: Date | null
  excerpt: string
}

export interface EvidenceStore {
  /**
   * Inserts each record, or only moves `last_seen_at` when the fingerprint is
   * known. Returns when each fingerprint was first seen. Safe to repeat.
   */
  touch(items: readonly EvidenceRecord[], seenAt: Date): Promise<ReadonlyMap<string, Date>>
}

export interface EvidenceItem extends BriefSource {
  symbols: string[]
  excerpt: string
  /** How many outlets carried it. More copies are not more confirmation. */
  copies: number
  /** An earlier brief already cited this story. */
  reported: boolean
  form: string | null
}

type Story = Pick<BriefSource, 'title' | 'url' | 'publishedAt'>

const TRACKING_PARAM = /^(utm_|mc_|ga_|at_|guc|fbclid|gclid|dclid|msclkid|igshid|cmpid|ocid|soc_|ref$|src$|source$|smid$|partner$)/i

/** One address per page: https, no tracking, no fragment. Null when it is not a web page. */
export function canonicalUrl(raw: string): string | null {
  let u: URL
  try {
    u = new URL(raw)
  }
  catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const params = [...u.searchParams].filter(([k]) => !TRACKING_PARAM.test(k)).sort(([a], [b]) => a.localeCompare(b))
  const query = params.length ? `?${new URLSearchParams(params)}` : ''
  return `https://${u.host}${u.pathname.replace(/\/+$/, '')}${query}`
}

const UNIT_MS: Record<string, number> = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 7 * 86_400_000 }

/** Search providers send ISO times, ISO without a zone (UTC), or "3 hours ago". Anything else is unknown. */
export function parseWhen(raw: string | null | undefined, now: Date): string | null {
  if (!raw) return null
  const ago = raw.match(/^(\d+)\s+(minute|hour|day|week)s?\s+ago$/i)
  const zoneless = /^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(raw)
  const at = ago ? now.getTime() - Number(ago[1]) * UNIT_MS[ago[2]!.toLowerCase()]! : Date.parse(zoneless ? `${raw}Z` : raw)
  // A time in the future is a bad date, not news from tomorrow.
  return Number.isNaN(at) || at > now.getTime() + UNIT_MS.day! ? null : new Date(at).toISOString()
}

const FILLER = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'its', 'has', 'are', 'was', 'after', 'over', 'amid', 'says', 'said'])

function plain(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}.%]+/gu, ' ').trim()
}

/** The headline without the " - Reuters" that aggregators append. */
function headline(title: string): string {
  const cut = title.replace(/\s+[-–—|]\s+[^-–—|]{2,40}$/, '')
  return plain(cut.split(/\s+/).length >= 4 ? cut : title)
}

function words(text: string): Set<string> {
  return new Set(plain(text).split(' ').filter(w => w.length > 2 && !FILLER.has(w)).map(w => w.length > 3 ? w.replace(/s$/, '') : w))
}

function overlap(a: Set<string>, b: Set<string>): number {
  const shared = [...a].filter(w => b.has(w)).length
  return shared / (a.size + b.size - shared || 1)
}

const numbers = (text: string): string => [...new Set(text.match(/\d+(?:\.\d+)?/g) ?? [])].sort().join()

/** Long enough that two stories sharing it are the same story. */
const distinctive = (h: string): boolean => h.split(' ').length >= 4 || (/[^\x00-\x7F]/.test(h) && h.length >= 10)

const SAME_EVENT_MS = 3 * 86_400_000

function sameHeadline(a: Story, b: Story): boolean {
  const h = headline(a.title)
  return distinctive(h) && h === headline(b.title) && sameTime(a, b)
}

/** Daily columns reuse a headline, so the same words a week apart are a new story. */
function sameTime(a: Story, b: Story): boolean {
  return !a.publishedAt || !b.publishedAt || Math.abs(Date.parse(a.publishedAt) - Date.parse(b.publishedAt)) <= SAME_EVENT_MS
}

/** A rewrite keeps the lead paragraph. The headline numbers must match: "falls 3%" and "falls 5%" are two stories. */
function sameStory(a: Story & { excerpt: string }, b: Story & { excerpt: string }): boolean {
  return sameHeadline(a, b) || (
    sameTime(a, b)
    && numbers(a.title) === numbers(b.title)
    && overlap(words(a.title), words(b.title)) >= 0.5
    && overlap(words(a.excerpt), words(b.excerpt)) >= 0.6
  )
}

/** A headline is keyed with its day, because daily columns reuse theirs. */
function fingerprintOf(kind: BriefSource['kind'], { title, url, publishedAt }: Story): string {
  const h = headline(title)
  const key = kind === 'news' && distinctive(h) ? `title|${h}|${publishedAt?.slice(0, 10) ?? ''}` : `url|${url}`
  return createHash('sha256').update(key).digest('hex')
}

/**
 * Everything one brief may cite. News that repeats a story already here folds
 * into it, so twenty copies of a wire story are one source.
 */
export class EvidenceBook {
  private byId = new Map<string, EvidenceItem>()
  private urls = new Map<string, EvidenceItem>()
  /** First-seen times could not be read, so the brief cannot tell old from new by them. */
  noveltyUnknown = false

  constructor(private opts: { store: EvidenceStore; now: Date; cited: readonly Story[] }) {}

  items(): EvidenceItem[] {
    return [...this.byId.values()]
  }

  get(id: string): EvidenceItem | undefined {
    return this.byId.get(id)
  }

  /** App data, such as a position. It changes every minute, so it is never stored as a story. */
  addData(data: { id: string; title: string; url: string; excerpt: string; symbols: string[] }): EvidenceItem {
    const now = this.opts.now.toISOString()
    const item: EvidenceItem = { ...data, kind: 'data', publisher: null, publishedAt: now, firstSeenAt: now, copies: 1, reported: false, form: null }
    this.byId.set(item.id, item)
    return item
  }

  /**
   * Returns the item each input ended up in, or null for one left out: no
   * usable address, or past `maxStories` new ones. Copies of a story do not
   * count, so a much-repeated one cannot crowd out the rest.
   */
  async add(raws: readonly RawEvidence[], maxStories = Infinity): Promise<Array<EvidenceItem | null>> {
    const records = new Map<string, { record: EvidenceRecord; item: EvidenceItem }>()
    const room = this.byId.size + maxStories
    const placed = raws.map((raw): EvidenceItem | null => {
      const url = canonicalUrl(raw.url)
      if (!url || !raw.title.trim()) return null
      const publishedAt = parseWhen(raw.publishedAt, this.opts.now)
      const publisher = raw.publisher ?? new URL(url).host.replace(/^www\./, '')
      const fingerprint = fingerprintOf(raw.kind, { title: raw.title, url, publishedAt })
      const item = this.place({ ...raw, url, publishedAt }, publisher, fingerprint, this.byId.size < room)
      if (!item) return null
      records.set(fingerprint, {
        record: { fingerprint, title: raw.title, url, publisher, kind: raw.kind, symbols: raw.symbols, publishedAt: publishedAt ? new Date(publishedAt) : null, excerpt: raw.excerpt },
        item,
      })
      return item
    })
    if (records.size > 0) await this.lookUp([...records.values()])
    return placed
  }

  // Synchronous, so two tool calls finishing together cannot both miss each other's copy.
  private place(raw: RawEvidence & { publishedAt: string | null }, publisher: string, fingerprint: string, hasRoom: boolean): EvidenceItem | null {
    const known = this.urls.get(raw.url)
      ?? (raw.kind === 'news' ? this.items().find(i => i.kind === 'news' && sameStory(i, raw)) : undefined)
    if (known) {
      if (!this.urls.has(raw.url)) known.copies += 1
      this.urls.set(raw.url, known)
      known.symbols = [...new Set([...known.symbols, ...raw.symbols])]
      if (raw.excerpt.length > known.excerpt.length) known.excerpt = raw.excerpt
      return known
    }
    if (!hasRoom) return null
    const item: EvidenceItem = {
      id: `${raw.kind}-${fingerprint.slice(0, 10)}`,
      kind: raw.kind,
      title: raw.title.trim(),
      url: raw.url,
      publisher,
      publishedAt: raw.publishedAt,
      firstSeenAt: this.opts.now.toISOString(),
      symbols: [...raw.symbols],
      excerpt: raw.excerpt,
      copies: 1,
      reported: this.opts.cited.some(c => canonicalUrl(c.url) === raw.url || (raw.kind === 'news' && sameHeadline(c, raw))),
      form: raw.form ?? null,
    }
    this.byId.set(item.id, item)
    this.urls.set(raw.url, item)
    return item
  }

  private async lookUp(rows: Array<{ record: EvidenceRecord; item: EvidenceItem }>): Promise<void> {
    try {
      const seen = await this.opts.store.touch(rows.map(r => r.record), this.opts.now)
      for (const { record, item } of rows) {
        const at = seen.get(record.fingerprint)?.toISOString()
        if (at && at < item.firstSeenAt) item.firstSeenAt = at
      }
    }
    catch (err) {
      console.error('[briefs] evidence lookup failed', err)
      this.noveltyUnknown = true
    }
  }
}

/** The part of an evidence item a stored brief keeps. */
export function toBriefSource(item: EvidenceItem): BriefSource {
  const { id, title, url, publisher, publishedAt, kind, firstSeenAt } = item
  return { id, title, url, publisher, publishedAt, kind, firstSeenAt }
}
