import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import { candidateFor } from '../lib/briefs/ideas'
import type { Dossier } from '../lib/briefs/gather'
import type { EvidenceItem, RawEvidence } from '../lib/briefs/evidence'
import type { ContextualNews, GetContextualNewsArgs } from '../lib/contextual-news'
import { parseListing, symbolKey, type Listing } from '../lib/briefs/listing'
import { ownerAmounts, refuseToSend } from '../lib/briefs/privacy'
import { mentionsSymbol } from '../lib/briefs/subjects'
import { yahooNews } from '../lib/yahoo-news'
import { untilAborted, within } from '../lib/within'

/**
 * The chat tools the brief analyst may call. An allowlist, so that a tool added
 * later is closed to it until someone decides otherwise. Every one only reads,
 * and runs in this process: a tool that fetches the app over HTTP needs the
 * owner's session cookie, which a scheduled brief does not have. None returns
 * the owner's amounts, because this step also writes searches that leave the app.
 */
export const ANALYST_TOOLS: ReadonlySet<string> = new Set([
  'market_snapshot', 'market_kline', 'technical_analysis',
  'search_web', 'news_pulse',
  'earnings_release', 'earnings_call_transcript', 'estimate_revisions', 'earnings_surprise',
  'research_get', 'convert_fx',
])

export const MAX_LOOKUPS = 16
const NO_LOOKUPS_LEFT = { error: 'No lookups left. Do not call another tool. Write your working notes now from the evidence you have.' }
const LOOKUP_MS = 40_000
const MAX_HITS = 8
const MAX_MACRO_HITS = 4
/** Asked for per news lookup. More than is kept, because copies fold. */
const NEWS_RESULTS = 15
/** What the analyst sees of one result. The evidence keeps less. */
const RESULT_CHARS = 12_000
const FILING_CHARS = 16_000

const CURRENCY_OF_PREFIX: Record<string, string> = { US: 'USD', HK: 'HKD', SG: 'SGD', MY: 'MYR', SH: 'CNY', SZ: 'CNY', JP: 'JPY' }

const searchHit = z.object({ title: z.string(), url: z.string(), content: z.string().catch(''), published_date: z.string().nullish() })
const searchOutput = z.object({ results: z.array(searchHit) })
const newsGroups = { ticker: 'company news', macro: 'market news', contextual: 'sector and peer news' }
const pulseOutput = z.object({ ticker: z.array(searchHit), macro: z.array(searchHit), contextual: z.array(searchHit), failed: z.array(z.enum(['ticker', 'macro', 'contextual'])).optional() })
const releaseOutput = z.object({ status: z.literal('ok'), ticker: z.string(), form: z.string(), filing_date: z.string(), exhibit_url: z.string(), text: z.string() })
const quoteOutput = z.object({ code: z.string().trim().min(1), name: z.string().nullish(), lastPrice: z.number().positive(), prevClosePrice: z.number().nullish(), changeRate: z.number().nullish(), currency: z.string().nullish() })

type Hit = z.infer<typeof searchHit>
type Outcome = 'success' | 'empty' | 'failed' | { partial: string[] }

/** Each tool says "failed" and "nothing there" in its own words. Anything not recognised as either is a result. */
function outcomeOf(name: string, output: unknown): Outcome {
  if (output === null || typeof output !== 'object') return 'failed'
  const pulse = pulseOutput.safeParse(output)
  if (pulse.success) {
    const found = pulse.data.ticker.length + pulse.data.macro.length + pulse.data.contextual.length > 0
    if (pulse.data.failed?.length) return found ? { partial: pulse.data.failed.map(group => newsGroups[group]) } : 'failed'
    return found ? 'success' : 'empty'
  }
  const o = output as Record<string, unknown>
  if (typeof o.error === 'string') return /^(no research run|run not found|could not resolve .*\((not_found|ambiguous)\))/i.test(o.error) ? 'empty' : 'failed'
  if (o.status === 'unavailable') return o.reason === 'empty' ? 'empty' : 'failed'
  if (o.status === 'not_found' || o.status === 'no_release') return 'empty'
  if (o.ok === false) return 'failed'
  if (name === 'market_snapshot' && !quoteOutput.safeParse(o).success) return 'failed'
  for (const list of ['results', 'bars', 'history', 'quarters']) {
    if (Array.isArray(o[list]) && o[list].length === 0 && !o.next_earnings_date && !o.next_quarter) return 'empty'
  }
  return 'success'
}

/**
 * Puts what a lookup returned into the evidence, and hands it back with the
 * ids to cite it by. Something never registered cannot be cited.
 */
async function register(name: string, listing: Listing | null, output: unknown, d: Dossier): Promise<unknown> {
  const quote = name === 'market_snapshot' ? quoteOutput.safeParse(output).data : undefined
  if (quote && listing && symbolKey(quote.code) !== listing.symbol) {
    d.gaps.push(`The quote looked up for ${listing.symbol} was for another security, so it was not used.`)
    return { error: `This lookup answered for ${quote.code}, not ${listing.symbol}. Nothing is known about ${listing.symbol} from it.` }
  }
  const about = listing ? [listing.symbol] : []
  if (listing) d.mentions.add(listing.symbol)
  const cite = async (hits: Hit[], symbols: string[], macro = false) => {
    const limit = macro ? MAX_MACRO_HITS : MAX_HITS
    const items = await d.book.add(hits.map((h): RawEvidence => ({
      kind: 'news', title: h.title, url: h.url, excerpt: h.content,
      symbols: symbols.filter(s => mentionsSymbol(`${h.title} ${h.content}`, s, d.names)), publishedAt: h.published_date, macro, lookedUp: true,
    })), limit)
    // The book limits new stories only. A lookup can also return stories gathered earlier.
    const unique = [...new Set(items)].filter(i => i !== null)
    leftOut += items.filter(i => i === null).length + Math.max(0, unique.length - limit)
    return unique.slice(0, limit).map(i => ({ source_id: i.id, already_reported: i.reported, title: i.title, publisher: i.publisher, published: i.publishedAt, content: i.excerpt }))
  }
  let leftOut = 0
  const omitted = () => leftOut ? { left_out: leftOut } : {}

  const search = searchOutput.safeParse(output)
  if (search.success) {
    const results = await cite(search.data.results, [])
    return { results, ...omitted() }
  }
  const pulse = pulseOutput.safeParse(output)
  if (pulse.success) {
    const { ticker, macro, contextual, failed } = pulse.data
    const cited = { ticker: await cite(ticker, about), macro: await cite(macro, [], true), contextual: await cite(contextual, []) }
    return { ...cited, ...(failed ? { failed } : {}), ...omitted() }
  }
  const release = releaseOutput.safeParse(output)
  if (release.success) {
    const { text, ...r } = release.data
    const [item] = await d.book.add([{
      kind: 'filing', title: `${r.ticker} earnings release, filed ${r.filing_date}`, url: r.exhibit_url, excerpt: text, read: true,
      symbols: about, publisher: 'SEC', publishedAt: r.filing_date, form: r.form, lookedUp: true,
    }])
    return item ? { source_id: item.id, ...r, text: text.slice(0, RESULT_CHARS) } : { error: 'The release has no usable address.' }
  }

  // Only a listing asked for with its market has a price a call can rest on.
  if (quote && listing?.kind === 'listed' && !listing.bare) {
    const { lastPrice, prevClosePrice, changeRate, currency } = quote
    const known = d.names.get(listing.symbol)
    // The tracker repeats the ticker when it has no name.
    if (quote.name && (!known || symbolKey(known) === listing.symbol)) d.names.set(listing.symbol, quote.name)
    d.quotes.set(listing.symbol, {
      price: lastPrice,
      previousClose: prevClosePrice ?? null,
      currency: currency ?? d.quotes.get(listing.symbol)?.currency ?? CURRENCY_OF_PREFIX[listing.symbol.slice(0, 2)] ?? null,
      changePct: changeRate == null ? null : changeRate * 100,
    })
  }
  const json = JSON.stringify(output)
  const item = d.book.addData({
    id: `data-${name}${listing ? `-${listing.symbol}` : ''}`,
    title: `${name.replaceAll('_', ' ')}${listing ? `: ${listing.symbol}` : ''}`,
    url: listing ? `/research/${listing.symbol}` : '/portfolio',
    excerpt: json,
    withoutAmounts: json,
    symbols: about,
    lookedUp: true,
  })
  return { source_id: item.id, data: json.length > RESULT_CHARS ? `${json.slice(0, RESULT_CHARS)}… [shortened]` : output }
}

/** The symbol argument of a tool, in its one spelling. Null when the tool was not given one. */
function listingIn(input: Record<string, unknown>): { field: 'symbol' | 'code'; listing: Listing } | null {
  for (const field of ['symbol', 'code'] as const) {
    const raw = input[field]
    if (typeof raw === 'string' && raw.trim()) return { field, listing: parseListing(raw) }
  }
  return null
}

const newsQuery = z.string().trim().regex(/^\S+(?:\s+\S+){0,2}$/)
const SYMBOL = /^[A-Z0-9.^=_-]{1,32}$/

function revealsOwnership(text: string): boolean {
  return /\b(?:my|our)\s+(?:[\w.$-]+\s+){0,3}(?:portfolio|holdings?|positions?|shares?)\b/i.test(text)
    || /\b(?:(?:I|we)\s+(?:own|hold)|the owner)\b/i.test(text)
    || (/\b(?:I|we|my|our|me)\b/i.test(text) && /\b\d+\s+(?:[\w.$-]+\s+){0,2}shares?\b/i.test(text))
}

export interface AnalystToolOptions {
  readFiling?: (item: EvidenceItem) => Promise<string>
  news?: (args: GetContextualNewsArgs) => Promise<ContextualNews>
  signal?: AbortSignal
  /**
   * True once every tool must refuse. A Claude Code or Codex turn keeps the
   * tools it started with, so they cannot be taken away while it runs.
   */
  closed?: () => boolean
}

async function liveReadFiling(item: EvidenceItem): Promise<string> {
  const { getFilingText } = await import('../lib/sec-edgar')
  return getFilingText({ form: item.form ?? '', url: item.url }, FILING_CHARS)
}

async function liveNews(args: GetContextualNewsArgs): Promise<ContextualNews> {
  const { getContextualNews } = await import('../lib/contextual-news')
  return getContextualNews(args)
}

/** The allowed chat tools, each registering what it finds in the dossier's evidence, plus one that opens a gathered filing. */
export function analystTools(chatTools: ToolSet, d: Dossier, { readFiling = liveReadFiling, news = liveNews, signal, closed = () => false }: AnalystToolOptions = {}): ToolSet {
  const owned = ownerAmounts(d)
  const holdings = new Set([
    ...(d.investments?.positions ?? []), ...(d.netWorth?.positions ?? []),
    ...(d.netWorth?.moomoo_live ?? []), ...(d.netWorth?.moomoo_paper ?? []),
  ].filter(p => ('qty' in p ? p.qty : p.quantity) !== 0).map(p => symbolKey(p.symbol)))
  let used = 0

  const gap = (text: string) => { if (!d.gaps.includes(text)) d.gaps.push(text) }
  /**
   * Runs one lookup within the budget. Only the read is raced against the
   * clock, and `keep` runs only for an answer that made it, so a late one
   * cannot change evidence the writer already has.
   */
  const lookUp = async <T>(name: string, label: string, read: () => Promise<T>, keep: (output: T) => Promise<unknown>): Promise<unknown> => {
    used += 1
    if (used > MAX_LOOKUPS) return NO_LOOKUPS_LEFT
    const answer = await untilAborted(within<{ value: T } | null>(
      Promise.resolve().then(read).then(value => ({ value })), LOOKUP_MS, null,
    ), signal)
    signal?.throwIfAborted()
    if (d.book.frozen) return { error: 'The investigation is over.' }
    const outcome = answer ? outcomeOf(name, answer.value) : 'failed'
    if (outcome === 'failed') {
      gap(`A follow-up lookup (${label}) could not be read.`)
      return { error: 'This lookup failed. That says nothing about whether there was anything to find.' }
    }
    if (outcome === 'empty') return { nothing_found: true, note: 'The lookup worked and had nothing to return.' }
    if (typeof outcome === 'object') gap(`The follow-up check of ${outcome.partial.join(', ')} (${label}) was only partly read.`)
    return keep(answer!.value)
  }

  // Stored research holds prose written with the owner's position in view. Its history is dates and ratings.
  const narrowed: Record<string, { inputSchema: z.ZodTypeAny; description: string; run: (input: Record<string, unknown>, original: (input: unknown) => unknown) => unknown }> = {
    research_get: {
      description: 'The dated ratings and confidence of past research runs on a symbol.',
      inputSchema: z.object({ symbol: z.string() }),
      run: ({ symbol }, original) => original({ view: 'history', symbol }),
    },
    search_web: {
      description: 'Find recent news on Yahoo Finance using a Yahoo symbol or a topic of up to three words.',
      inputSchema: z.object({ query: newsQuery }),
      run: async ({ query }) => ({ results: await yahooNews(String(query).trim(), NEWS_RESULTS) }),
    },
    news_pulse: {
      description: 'Recent news about one company, and the market news beside it.',
      inputSchema: z.object({ symbol: z.string(), companyName: z.string().optional() }),
      run: ({ symbol, companyName }) => news({ symbol: String(symbol), ...(companyName ? { companyName: String(companyName) } : {}), maxResults: NEWS_RESULTS, angles: false, forBrief: true }),
    },
  }

  const out: ToolSet = {}
  for (const [name, def] of Object.entries(chatTools)) {
    const execute = def.execute
    if (!ANALYST_TOOLS.has(name) || !execute) continue
    const own = narrowed[name]
    out[name] = tool({
      description: own?.description ?? def.description,
      inputSchema: own?.inputSchema ?? def.inputSchema,
      execute: async (given: Record<string, unknown>, ctx) => {
        for (const [key, value] of Object.entries(given)) {
          if (typeof value !== 'string' && !(key === 'amount' && typeof value === 'number')) continue
          const refusal = refuseToSend(value, owned)
          if (refusal) return { error: refusal }
        }
        if (name === 'search_web' || name === 'news_pulse') {
          const text = Object.values(given).join(' ')
          if (revealsOwnership(text) || [...holdings].filter(s => mentionsSymbol(text, s, d.names)).length > 3) {
            return { error: 'Search for public facts. Keep ownership and lists of holdings private.' }
          }
        }
        if (name === 'search_web' && !newsQuery.safeParse(given.query).success) {
          return { error: 'Give a Yahoo symbol or a topic of up to three words.' }
        }
        const named = listingIn(given)
        if (named && (named.listing.kind === 'invalid' || !SYMBOL.test(named.listing.symbol))) {
          return { error: `${named.listing.symbol} is not a symbol. Write the market and its code, such as US.NVDA or HK.00700.` }
        }
        const input = named?.listing.kind === 'listed' && !named.listing.bare ? { ...given, [named.field]: named.listing.symbol } : given
        return lookUp(
          name,
          `${name.replaceAll('_', ' ')}${named ? ` for ${named.listing.symbol}` : ''}`,
          async () => own ? own.run(input, i => execute(i, ctx)) : execute(input, ctx),
          output => register(name, named?.listing ?? null, output, d),
        )
      },
    })
  }
  const ideas = d.ideas
  if (ideas) out.check_idea = tool({
    description: 'Check one new US stock named in news against the same filters as the morning screen. Give its US symbol and news source id.',
    inputSchema: z.object({ symbol: z.string(), source_id: z.string() }),
    execute: async ({ symbol, source_id }) => {
      const listing = parseListing(symbol)
      const story = d.book.get(source_id)
      if (listing.kind !== 'listed' || listing.bare || !listing.symbol.startsWith('US.') || story?.kind !== 'news') {
        return { error: 'Give a US listing such as US.AMD and a news source id.' }
      }
      const key = listing.symbol
      return lookUp('check_idea', `valuation for ${key}`, async () => ({ row: await ideas.lookup(key) }), async ({ row }) => {
        const candidate = row && row.symbol === key && candidateFor(row.facts, row.facts, d.now)
        if (!candidate || candidate.symbol !== key) return { error: 'This stock did not qualify for a new idea.' }
        if (!mentionsSymbol(`${story.title} ${story.excerpt}`, key, new Map([[key, candidate.name]]))) {
          return { error: 'The story does not name this company.' }
        }
        const id = ideas.register(candidate)
        return { source_id: id, data: d.book.get(id)?.excerpt }
      })
    },
  })
  out.read_filing = tool({
    description: 'Open the text of a company filing listed in the evidence, by its source id (filing-…). Use it whenever a filing covers something a headline claims, and before relying on a filing marked as not read yet.',
    inputSchema: z.object({ source_id: z.string() }),
    execute: async ({ source_id }) => {
      const item = d.book.get(source_id)
      if (!item?.form) return { error: `${source_id} is not a company filing in the evidence.` }
      return lookUp('read_filing', `the text of ${item.title}`, async () => ({ text: await readFiling(item) }), async (output) => {
        const { text } = output as { text: string }
        await d.book.add([{ ...item, publishedAt: item.publishedAt, form: item.form!, excerpt: text, read: true, lookedUp: true }])
        return { source_id, title: item.title, text }
      })
    },
  })
  for (const t of Object.values(out)) {
    const run = t.execute
    if (run) t.execute = (input, options) => closed() ? NO_LOOKUPS_LEFT : run(input, options)
  }
  return out
}
