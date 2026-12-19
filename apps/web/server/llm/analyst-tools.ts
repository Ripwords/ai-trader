import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import type { Dossier } from '../lib/briefs/gather'
import type { EvidenceItem, RawEvidence } from '../lib/briefs/evidence'
import { untilAborted, within } from '../lib/within'

/**
 * The chat tools the brief analyst may call. An allowlist, so that a tool added
 * later is closed to it until someone decides otherwise. Every one only reads,
 * and runs in this process: a tool that fetches the app over HTTP needs the
 * owner's session cookie, which a scheduled brief does not have.
 */
export const ANALYST_TOOLS: ReadonlySet<string> = new Set([
  'market_snapshot', 'market_kline', 'technical_analysis',
  'search_news', 'search_web', 'news_pulse',
  'earnings_release', 'earnings_call_transcript', 'estimate_revisions', 'earnings_surprise',
  'research_get', 'investment_performance', 'convert_fx',
])

const MAX_LOOKUPS = 16
const LOOKUP_MS = 40_000
/** What the analyst sees of one result, and what the writer sees of it again. */
const RESULT_CHARS = 20_000
const EXCERPT_CHARS = 2_500
const FILING_CHARS = 16_000
const FILING_EXCERPT_CHARS = 6_000

const CURRENCY_OF_PREFIX: Record<string, string> = { US: 'USD', HK: 'HKD', SG: 'SGD', MY: 'MYR', SH: 'CNY', SZ: 'CNY', JP: 'JPY' }

const searchHit = z.object({ title: z.string(), url: z.string(), content: z.string().catch(''), published_date: z.string().nullish() })
const searchOutput = z.object({ results: z.array(searchHit) })
const pulseOutput = z.object({ ticker: z.array(searchHit), macro: z.array(searchHit), contextual: z.array(searchHit) })
const releaseOutput = z.object({ status: z.literal('ok'), ticker: z.string(), form: z.string(), filing_date: z.string(), exhibit_url: z.string(), text: z.string() })
const quoteOutput = z.object({ lastPrice: z.number().positive(), prevClosePrice: z.number().nullish(), changeRate: z.number().nullish(), currency: z.string().nullish() })
const emptyOutput = z.union([z.object({ error: z.string() }), z.object({ status: z.enum(['unavailable', 'not_found', 'no_release']) })])

type Hit = z.infer<typeof searchHit>

function symbolIn(input: unknown): string | null {
  const { symbol, code } = z.object({ symbol: z.string().optional(), code: z.string().optional() }).catch({}).parse(input)
  const raw = (symbol ?? code ?? '').trim().toUpperCase()
  return /^[A-Z0-9.^-]{1,32}$/.test(raw) ? raw : null
}

function asNews(hit: Hit, symbols: string[]): RawEvidence {
  return { kind: 'news', title: hit.title, url: hit.url, excerpt: hit.content, symbols, publishedAt: hit.published_date }
}

/**
 * Puts what a lookup returned into the evidence, and hands it back with the
 * ids to cite it by. Something never registered cannot be cited.
 */
async function register(name: string, input: unknown, output: unknown, d: Dossier): Promise<unknown> {
  if (emptyOutput.safeParse(output).success) return output
  const symbol = symbolIn(input)
  const cite = async (hits: Hit[], symbols: string[]) => {
    const items = await d.book.add(hits.map(h => asNews(h, symbols)))
    return hits.flatMap((h, i) => items[i] ? [{ source_id: items[i].id, already_reported: items[i].reported, ...h }] : [])
  }

  const search = searchOutput.safeParse(output)
  if (search.success) return { results: await cite(search.data.results, []) }
  const pulse = pulseOutput.safeParse(output)
  if (pulse.success) {
    const { ticker, macro, contextual } = pulse.data
    return { ticker: await cite(ticker, []), macro: await cite(macro, []), contextual: await cite(contextual, []) }
  }
  const release = releaseOutput.safeParse(output)
  if (release.success) {
    const r = release.data
    const [item] = await d.book.add([{ kind: 'filing', title: `${r.ticker} earnings release, filed ${r.filing_date}`, url: r.exhibit_url, excerpt: r.text.slice(0, FILING_EXCERPT_CHARS), symbols: [], publisher: 'SEC', publishedAt: r.filing_date, form: r.form }])
    return item ? { source_id: item.id, ...r } : r
  }

  const quote = name === 'market_snapshot' ? quoteOutput.safeParse(output) : null
  const prefix = symbol?.match(/^([A-Z]{2})\../)?.[1]
  if (quote?.success && symbol && prefix) {
    const { lastPrice, prevClosePrice, changeRate, currency } = quote.data
    d.quotes.set(symbol, {
      price: lastPrice,
      previousClose: prevClosePrice ?? null,
      currency: currency ?? d.quotes.get(symbol)?.currency ?? CURRENCY_OF_PREFIX[prefix] ?? null,
      changePct: changeRate == null ? null : changeRate * 100,
    })
  }
  const json = JSON.stringify(output) ?? ''
  const item = d.book.addData({
    id: `data-${name}${symbol ? `-${symbol}` : ''}`,
    title: `${name.replaceAll('_', ' ')}${symbol ? `: ${symbol}` : ''}`,
    url: symbol ? `/research/${symbol}` : '/portfolio',
    excerpt: json.slice(0, EXCERPT_CHARS),
    symbols: symbol && d.quotes.has(symbol) ? [symbol] : [],
  })
  return { source_id: item.id, data: json.length > RESULT_CHARS ? `${json.slice(0, RESULT_CHARS)}… [shortened]` : output }
}

async function liveReadFiling(item: EvidenceItem): Promise<string> {
  const { getFilingText } = await import('../lib/sec-edgar')
  return getFilingText({ form: item.form ?? '', url: item.url }, FILING_CHARS)
}

/** The allowed chat tools, each registering what it finds in the dossier's evidence, plus one that opens a gathered filing. */
export function analystTools(
  chatTools: ToolSet,
  d: Dossier,
  opts: { readFiling?: (item: EvidenceItem) => Promise<string>; signal?: AbortSignal } = {},
): ToolSet {
  const readFiling = opts.readFiling ?? liveReadFiling
  let used = 0

  /** Runs one lookup within the budget. A failure is told to the analyst and to the owner. */
  const lookUp = async (label: string, run: () => Promise<unknown>): Promise<unknown> => {
    used += 1
    if (used > MAX_LOOKUPS) return { error: 'No lookups left. Work with the evidence you have.' }
    const answer = await untilAborted(within<{ value: unknown } | null>(
      Promise.resolve().then(run).then(value => ({ value })), LOOKUP_MS, null,
    ), opts.signal)
    if (answer) return answer.value
    const gap = `A follow-up lookup (${label}) could not be read.`
    if (!d.gaps.includes(gap)) d.gaps.push(gap)
    return { error: 'This lookup failed. That says nothing about whether there was anything to find.' }
  }

  const out: ToolSet = {}
  for (const [name, def] of Object.entries(chatTools)) {
    const execute = def.execute
    if (!ANALYST_TOOLS.has(name) || !execute) continue
    out[name] = tool({
      description: def.description,
      inputSchema: def.inputSchema,
      execute: (input: unknown, ctx) =>
        lookUp(name.replaceAll('_', ' '), async () => register(name, input, await execute(input, ctx), d)),
    })
  }
  out.read_filing = tool({
    description: 'Open the text of a company filing listed in the evidence, by its source id (filing-…). Use it whenever a filing covers something a headline claims, and before relying on a filing marked as not read yet.',
    inputSchema: z.object({ source_id: z.string() }),
    execute: async ({ source_id }) => {
      const item = d.book.get(source_id)
      if (!item?.form) return { error: `${source_id} is not a company filing in the evidence.` }
      return lookUp(`the text of ${item.title}`, async () => {
        const text = await readFiling(item)
        item.excerpt = text.slice(0, FILING_EXCERPT_CHARS)
        return { source_id, title: item.title, text }
      })
    },
  })
  return out
}
