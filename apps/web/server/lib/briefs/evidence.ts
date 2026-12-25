import { createHash } from 'node:crypto'
import type { BriefSource } from '../../../types/briefs'
import type { NewsArea } from '../headlines'
import { within } from '../within'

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
  /** For a filing: the excerpt is its text, not only a note that it exists. */
  read?: boolean
  area?: NewsArea
  /** About rates, the economy or a whole market, so it bears on every holding. */
  macro?: boolean
  /** The analyst went looking for it. */
  lookedUp?: boolean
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
  read: boolean
  area?: NewsArea
  macro: boolean
  lookedUp: boolean
  /** For app data: the part without the owner's amounts. Null when nothing of it may leave the writing step. */
  withoutAmounts: string | null
  /** Fingerprints and addresses of every copy folded in. */
  aliases: string[]
}

/** A source as a brief stores it. The aliases let a later brief recognise another copy of the story. */
export interface StoredSource extends BriefSource {
  aliases?: string[]
}

type Story = Pick<StoredSource, 'title' | 'url' | 'publishedAt' | 'aliases'> & { publisher?: string | null }

const TITLE_CHARS = 300
const EXCERPT_CHARS: Record<BriefSource['kind'], number> = { news: 1_000, filing: 6_000, data: 2_500 }
const MAX_ALIASES = 60
const STORE_MS = 8_000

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

const squash = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/** Whether `name` is how a headline would credit this publisher or site: Reuters, Yahoo Finance, WSJ in full. */
function namesPublisher(name: string, { publisher, url }: Pick<Story, 'publisher' | 'url'>): boolean {
  const host = new URL(url).hostname.replace(/^www\./, '')
  const site = squash(host)
  const parts = name.toLowerCase().replace(/^the\s+/, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const said = parts.join('')
  if (said.length < 2) return false
  return said === squash(publisher ?? '')
    || host.split('.').includes(said)
    || site === said
    || (parts.length > 1 && parts.every(p => p.length > 2 && site.includes(p)))
    || (parts.length > 1 && host.split('.').includes(parts.map(p => p[0]).join('')))
}

/**
 * The headline without the " - Reuters" that aggregators append. Any other
 * clause after a dash is part of the news, and so is the sign of a number.
 */
function headline(story: Story): string {
  const m = story.title.match(/^(.*\S)\s+[-–—|]\s+([^–—|]{2,40})$/)
  const title = m && namesPublisher(m[2]!, story) ? m[1]! : story.title
  return plain(title.replace(/(?<!\d)([+−-])\s*\p{Sc}?\s*(?=\d)/gu, (_, sign: string) => sign === '+' ? ' plus ' : ' minus '))
}

function words(text: string): Set<string> {
  return new Set(plain(text).split(' ').filter(w => w.length > 2 && !FILLER.has(w)).map(w => w.length > 3 ? w.replace(/s$/, '') : w))
}

/** How much of their wording two texts share, from 0 to 1. */
function overlap(a: Set<string>, b: Set<string>): number {
  const shared = [...a].filter(w => b.has(w)).length
  return shared / (a.size + b.size - shared || 1)
}

const numbers = (story: Story): string => [...new Set(headline(story).match(/(?:(?:plus|minus) )?\d+(?:\.\d+)?/g) ?? [])].sort().join()
/** "Falls 3%" and "falls 5%" are two stories, wherever they are published. */
const sameNumbers = (a: Story, b: Story): boolean => numbers(a) === numbers(b)

/** Long enough that two stories sharing it are the same story. */
const distinctive = (h: string): boolean => h.split(' ').length >= 4 || (/[^\x00-\x7F]/.test(h) && h.length >= 10)

const SAME_EVENT_MS = 3 * 86_400_000

function sameHeadline(a: Story, b: Story): boolean {
  const h = headline(a)
  return distinctive(h) && h === headline(b) && sameTime(a, b)
}

/** Daily columns reuse a headline, so the same words a week apart are a new story. */
function sameTime(a: Story, b: Story): boolean {
  return !a.publishedAt || !b.publishedAt || Math.abs(Date.parse(a.publishedAt) - Date.parse(b.publishedAt)) <= SAME_EVENT_MS
}

/** A rewrite keeps the lead paragraph. */
function sameStory(a: Story & { excerpt: string }, b: Story & { excerpt: string }): boolean {
  return sameHeadline(a, b) || (
    sameTime(a, b)
    && sameNumbers(a, b)
    && overlap(words(headline(a)), words(headline(b))) >= 0.5
    && overlap(words(a.excerpt), words(b.excerpt)) >= 0.6
  )
}

/** A headline is keyed with its day, because daily columns reuse theirs. */
function fingerprintOf(kind: BriefSource['kind'], story: Story): string {
  const h = headline(story)
  const signed = kind === 'news' && /(?:plus|minus) \d/.test(h)
  const key = kind === 'news' && distinctive(h) ? `title|${h}|${story.publishedAt?.slice(0, 10) ?? ''}`
    : `url|${story.url}${signed ? `|${numbers(story)}` : ''}`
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
  private closed = false

  constructor(private opts: { store: EvidenceStore; now: Date; cited: readonly Story[] }) {}

  /** The writer works from what is here now; a lookup that answers later changes nothing. */
  freeze(): void {
    this.closed = true
  }

  get frozen(): boolean {
    return this.closed
  }

  items(): EvidenceItem[] {
    return [...this.byId.values()]
  }

  get(id: string): EvidenceItem | undefined {
    return this.byId.get(id)
  }

  /** App data, such as a position. It changes every minute, so it is never stored as a story. */
  addData(data: { id: string; title: string; url: string; excerpt: string; symbols: string[]; withoutAmounts: string | null; lookedUp?: boolean }): EvidenceItem {
    if (this.closed) throw new Error('The evidence is closed.')
    const now = this.opts.now.toISOString()
    const item: EvidenceItem = {
      ...data, excerpt: data.excerpt.slice(0, EXCERPT_CHARS.data), withoutAmounts: data.withoutAmounts?.slice(0, EXCERPT_CHARS.data) ?? null,
      kind: 'data', publisher: null, publishedAt: now, firstSeenAt: now, copies: 1, reported: false, form: null,
      read: true, macro: false, lookedUp: data.lookedUp ?? false, aliases: [],
    }
    this.byId.set(item.id, item)
    return item
  }

  /**
   * Returns the item each input ended up in, or null for one left out: no
   * usable address, or past `maxStories` new ones. Copies of a story do not
   * count, so a much-repeated one cannot crowd out the rest.
   */
  async add(raws: readonly RawEvidence[], maxStories = Infinity): Promise<Array<EvidenceItem | null>> {
    if (this.closed) return raws.map(() => null)
    const records = new Map<string, { record: EvidenceRecord; item: EvidenceItem }>()
    const room = this.byId.size + maxStories
    const placed = raws.map((given): EvidenceItem | null => {
      const raw = { ...given, title: given.title.trim().slice(0, TITLE_CHARS), excerpt: given.excerpt.slice(0, EXCERPT_CHARS[given.kind]) }
      const url = canonicalUrl(raw.url)
      if (!url || !raw.title) return null
      const publishedAt = parseWhen(raw.publishedAt, this.opts.now)
      const publisher = raw.publisher ?? new URL(url).host.replace(/^www\./, '')
      const fingerprint = fingerprintOf(raw.kind, { title: raw.title, url, publisher, publishedAt })
      const item = this.place({ ...raw, url, publishedAt, publisher }, fingerprint, this.byId.size < room)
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
  private place(raw: RawEvidence & { publishedAt: string | null; publisher: string }, fingerprint: string, hasRoom: boolean): EvidenceItem | null {
    const atAddress = this.urls.get(raw.url)
    // A page whose headline now gives another number has become another story.
    const samePage = atAddress && (raw.kind !== 'news' || sameNumbers(atAddress, raw)) ? atAddress : undefined
    const reported = this.isReported(raw, fingerprint)
    const known = samePage
      ?? (raw.kind === 'news' ? this.items().find(i => i.kind === 'news' && sameStory(i, raw)) : undefined)
    if (known) {
      if (!samePage) known.copies += 1
      this.urls.set(raw.url, known)
      known.symbols = [...new Set([...known.symbols, ...raw.symbols])]
      known.reported ||= reported
      // A market search can return a copy of a general headline.
      known.area ??= raw.area
      known.macro = !known.area && (known.macro || !!raw.macro)
      known.lookedUp ||= raw.lookedUp ?? false
      known.aliases = [...new Set([...known.aliases, fingerprint, raw.url])].slice(0, MAX_ALIASES)
      // Only the same page may improve the text: another outlet's words would be cited under this one's link.
      const readNow = !known.read && raw.read === true
      if (known.url === raw.url && (readNow || (known.read === (raw.read ?? false) && raw.excerpt.length > known.excerpt.length))) {
        known.excerpt = raw.excerpt
        known.read = raw.read ?? false
      }
      return known
    }
    const id = `${raw.kind}-${fingerprint.slice(0, 10)}`
    const taken = this.byId.get(id)
    if (taken || !hasRoom) return taken ?? null
    const item: EvidenceItem = {
      id,
      kind: raw.kind,
      title: raw.title,
      url: raw.url,
      publisher: raw.publisher,
      publishedAt: raw.publishedAt,
      firstSeenAt: this.opts.now.toISOString(),
      symbols: [...raw.symbols],
      excerpt: raw.excerpt,
      copies: 1,
      reported,
      form: raw.form ?? null,
      read: raw.read ?? false,
      area: raw.area,
      macro: !raw.area && !!raw.macro,
      lookedUp: raw.lookedUp ?? false,
      withoutAmounts: null,
      aliases: [fingerprint, raw.url],
    }
    this.byId.set(item.id, item)
    this.urls.set(raw.url, item)
    return item
  }

  private isReported(raw: RawEvidence & Story, fingerprint: string): boolean {
    return this.opts.cited.some(c =>
      c.aliases?.includes(fingerprint)
      || ((canonicalUrl(c.url) === raw.url || c.aliases?.includes(raw.url)) && (raw.kind !== 'news' || sameNumbers(c, raw)))
      || (raw.kind === 'news' && sameHeadline(c, raw)))
  }

  private async lookUp(rows: Array<{ record: EvidenceRecord; item: EvidenceItem }>): Promise<void> {
    if (this.noveltyUnknown) return
    try {
      const seen = await within<ReadonlyMap<string, Date> | null>(this.opts.store.touch(rows.map(r => r.record), this.opts.now), STORE_MS, null)
      if (this.closed) return
      if (!seen) throw new Error('the evidence store failed or did not answer in time')
      for (const { record, item } of rows) {
        const at = seen.get(record.fingerprint)?.toISOString()
        if (at && at < item.firstSeenAt) item.firstSeenAt = at
      }
    }
    catch (err) {
      console.error('[briefs] evidence lookup failed', err)
      if (!this.closed) this.noveltyUnknown = true
    }
  }
}

/** A lookup shows the analyst more of a long answer than is kept here, so what is missing here may have been there. */
export const wasClipped = (item: EvidenceItem): boolean => item.lookedUp && item.kind !== 'news' && item.excerpt.length >= EXCERPT_CHARS[item.kind]

/** The part of an evidence item a stored brief keeps. */
export function toBriefSource(item: EvidenceItem): StoredSource {
  const { id, title, url, publisher, publishedAt, kind, firstSeenAt, aliases } = item
  return { id, title, url, publisher, publishedAt, kind, firstSeenAt, ...(aliases.length ? { aliases } : {}) }
}
