import { tool } from 'ai'
import { getCookie, type H3Event } from 'h3'
import { z } from 'zod'
import { OWNER_VERDICT_LABEL } from '../../types/agents'
import type { ApiClient } from './http'
import { searchWithFallback } from '../lib/search'
import { klineWithFallback, snapshotWithFallback } from '../lib/market-fallback'
import { getContextualNews } from '../lib/contextual-news'
import { claimLiveConfirmation, releaseLiveConfirmation } from './live-confirmations'
import {
  orderTypeSchema,
  sessionSchema,
  timeInForceSchema,
  trailTypeSchema,
  type OrderChange,
  type OrderSettings,
} from '../lib/order-types'

// Self-fetches to this app's own /api routes; none of them stream.
const SELF_FETCH_TIMEOUT_MS = 30_000

/** The status of a failed self-fetch, with the route's own reason when it gave one. */
async function failureReason(res: Response): Promise<string> {
  const body = await res.json().catch(() => ({})) as { statusMessage?: string }
  return body.statusMessage ? `${res.status} ${body.statusMessage}` : String(res.status)
}

/** For a spelling the stored symbol does not match on its own, which only symbol resolution maps to it. */
async function latestRunUnderResolvedSymbol(userId: string, symbol: string) {
  const { resolveSymbol } = await import('../lib/yahoo')
  const { getLatestRunForSymbol } = await import('../lib/agents/runs-query')
  const resolution = await resolveSymbol(symbol)
  if (resolution.status !== 'resolved' || resolution.symbol === symbol) return null
  return getLatestRunForSymbol(userId, resolution.symbol)
}

interface MakeToolsOptions {
  event?: H3Event
  latestUserText?: string
  /** Stays the same when a reply is retried, so a retry cannot reuse a spent phrase. */
  latestUserMessageId?: string
}

type MakeToolsArg = H3Event | MakeToolsOptions | undefined

function isMakeToolsOptions(arg: MakeToolsArg): arg is MakeToolsOptions {
  return !!arg && ('latestUserText' in arg || 'latestUserMessageId' in arg || 'event' in arg)
}

function normalizeOptions(arg: MakeToolsArg): MakeToolsOptions {
  if (!arg) return {}
  if (isMakeToolsOptions(arg)) return arg
  return { event: arg }
}

function normalizeConfirmationText(value: string | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ').toUpperCase()
}

function formatLiveNumber(value: number): string {
  return String(value)
}

/** ` TRAIL RATIO 5 SPREAD 0.1`, or the parts of it that are set. */
function trailPhrase(args: Pick<OrderSettings, 'trail_type' | 'trail_value' | 'trail_spread'>): string {
  const trail = [args.trail_type, args.trail_value != null ? formatLiveNumber(args.trail_value) : undefined]
    .filter(part => part != null)
  const trailPart = trail.length ? ` TRAIL ${trail.join(' ')}` : ''
  const spreadPart = args.trail_spread != null ? ` SPREAD ${formatLiveNumber(args.trail_spread)}` : ''
  return `${trailPart}${spreadPart}`
}

/**
 * Every field that changes what the order does is in the phrase, so a
 * confirmed phrase cannot approve a different order. DAY and RTH are the
 * defaults and are left out, so an order that uses neither keeps the phrase
 * it had before time in force and sessions existed.
 */
export function expectedLivePlaceConfirmation(args: OrderSettings): string {
  const orderType = args.order_type ?? 'NORMAL'
  const pricePart = args.price != null ? ` @ ${formatLiveNumber(args.price)}` : ''
  const triggerPart = args.trigger_price != null ? ` TRIG ${formatLiveNumber(args.trigger_price)}` : ''
  const tifPart = args.time_in_force && args.time_in_force !== 'DAY' ? ` TIF ${args.time_in_force}` : ''
  const sessionPart = args.session && args.session !== 'RTH' ? ` SESSION ${args.session}` : ''
  return `LIVE PLACE ${args.side} ${args.qty} ${args.code} ${orderType}${pricePart}${triggerPart}${trailPhrase(args)}${tifPart}${sessionPart}`.toUpperCase()
}

export function expectedLiveModifyConfirmation(args: OrderChange): string {
  const pricePart = args.price != null ? ` PRICE ${formatLiveNumber(args.price)}` : ''
  const qtyPart = args.qty != null ? ` QTY ${args.qty}` : ''
  const triggerPart = args.trigger_price != null ? ` TRIG ${formatLiveNumber(args.trigger_price)}` : ''
  return `LIVE MODIFY ${args.order_id}${pricePart}${qtyPart}${triggerPart}${trailPhrase(args)}`.toUpperCase()
}

export function expectedLiveCancelConfirmation(args: { order_id: string }): string {
  return `LIVE CANCEL ${args.order_id}`.toUpperCase()
}

/**
 * Whether `text` holds `phrase` as whole words. A bare substring check let a
 * shorter number pass for a longer one at the end of the phrase: a typed
 * "... @ 150" confirmed an order sent at 15, and "LIVE CANCEL 1234" cancelled
 * order 12. A full stop or comma before a space still counts as a boundary,
 * but not one inside a number: "@ 1,000" does not confirm "@ 1".
 * The phrase must also not be followed by another order field, or the model
 * could drop a confirmed QTY, TRIG, TRAIL, TIF or SESSION and still pass.
 */
export function containsPhrase(text: string, phrase: string): boolean {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^A-Z0-9._-])${escaped}(?=$|[\\s;:!?)]|[.,](?:\\s|$))(?!\\s+(?:@|TRIG\\b|QTY\\b|PRICE\\b|TRAIL\\b|SPREAD\\b|TIF\\b|SESSION\\b))`).test(text)
}

function assertLiveTradeConfirmed(args: {
  trd_env?: 'SIMULATE' | 'REAL'
  expected: string
  provided?: string
  latestUserText?: string
}) {
  if (args.trd_env !== 'REAL') return

  const expected = normalizeConfirmationText(args.expected)
  const provided = normalizeConfirmationText(args.provided)
  const latestUserText = normalizeConfirmationText(args.latestUserText)
  if (provided !== expected || !containsPhrase(latestUserText, expected)) {
    throw new Error(
      `Live trade blocked. Ask the user to type this exact confirmation in their next message: ${expected}`,
    )
  }
}

/**
 * Run a confirmed REAL order action once per typed phrase. A refusal from the
 * api (4xx) means nothing reached the broker, so the phrase can be used again;
 * any other failure, such as a timeout, may hide an order that went through.
 */
async function onceForPhrase<T>(
  options: MakeToolsOptions,
  trdEnv: 'SIMULATE' | 'REAL' | undefined,
  phrase: string,
  run: () => Promise<T>,
): Promise<T> {
  if (trdEnv !== 'REAL') return run()
  const key = `${options.latestUserMessageId ?? normalizeConfirmationText(options.latestUserText)}|${normalizeConfirmationText(phrase)}`
  const claimed = await claimLiveConfirmation(key).catch(() => {
    throw new Error('Live trade blocked. Could not save the confirmation. No order was sent.')
  })
  if (!claimed) {
    throw new Error(
      `This confirmation was already used: ${normalizeConfirmationText(phrase)}. Do not place it again. List today's orders with trade_orders to see what went through; to send another, the user must type the phrase again in a new message.`,
    )
  }
  try {
    return await run()
  } catch (e) {
    const status = (e as { status?: number; statusCode?: number }).status ?? (e as { statusCode?: number }).statusCode
    if (status != null && status >= 400 && status < 500) await releaseLiveConfirmation(key)
    throw e
  }
}

const searchInput = z.object({
  query: z.string().trim().min(1),
  topic: z.enum(['finance', 'economy', 'investing', 'money_tools', 'other']),
  kind: z.enum(['web', 'news']).default('web'),
  maxResults: z.number().int().min(1).max(20).default(5),
})

const searchTurns = new Map<string, { at: number; count: number; confirmed: boolean }>()

function webSearchTool({ latestUserText, latestUserMessageId }: MakeToolsOptions) {
  const text = normalizeConfirmationText(latestUserText)
  const key = latestUserMessageId ? `id:${latestUserMessageId}` : text && `text:${text}`
  const local = { at: Date.now(), count: 0, confirmed: false }
  return tool({
    description:
      'Search the web for facts (kind=web) or recent news (kind=news). Prefer market tools and news_pulse for stock news. '
      + 'Choose the actual topic. Use economy for events with clear market effects, money_tools for brokers, banks, budgeting or trading software and this app, and other when unsure. '
      + 'Other topics need confirmation. Never change the topic to bypass it. Limit 3 searches per user message.',
    inputSchema: searchInput,
    execute: async (input) => {
      const { query, topic, kind, maxResults } = searchInput.parse(input)
      const now = Date.now()
      for (const [id, turn] of searchTurns) {
        if (now - turn.at > 24 * 60 * 60 * 1000) searchTurns.delete(id)
      }
      const turn = key ? searchTurns.get(key) ?? local : local
      if (topic === 'other') {
        // The entire remainder is the query. A word boundary would also approve a shorter search.
        const confirmed = text.match(/(?:^|[^\p{L}\p{N}_])YES, SEARCH THE WEB FOR: (.+)$/u)?.[1]
        if (turn.confirmed || confirmed !== normalizeConfirmationText(query)) {
          return { status: 'needs_confirmation' as const, query }
        }
      }
      if (turn.count >= 3) throw new Error('Limit of 3 web searches reached for this message.')
      // Reserve before awaiting the provider so parallel calls and retries share the limit.
      turn.count++
      if (topic === 'other') turn.confirmed = true
      if (key) searchTurns.set(key, turn)
      return { results: await searchWithFallback(kind, query, maxResults) }
    },
  })
}

const tradeHistoryInput = z.object({
  acc_id: z.string(),
  trd_env: z.enum(['SIMULATE', 'REAL']).default('REAL'),
  start: z.string().optional().describe('history start date YYYY-MM-DD (default: 30 days before end)'),
  end: z.string().optional().describe('history end date YYYY-MM-DD (default: today)'),
  code: z.string().optional().describe('optional moomoo symbol filter like US.NVDA (history only)'),
})

/** Any range or symbol filter means the moomoo history query, else today's list. */
function isHistoryQuery(args: z.infer<typeof tradeHistoryInput>): boolean {
  return args.start != null || args.end != null || args.code != null
}

function omitBlankFields(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  return Object.fromEntries(Object.entries(input).filter(([, value]) => typeof value !== 'string' || value.trim()))
}

const researchGetInput = z.preprocess(omitBlankFields, z.object({
  view: z.enum(['verdict', 'history']).default('verdict'),
  runId: z.string().optional(),
  symbol: z.string().optional(),
})).refine(args => args.view !== 'history' || (args.symbol?.trim() && args.runId === undefined), {
  message: 'History requires symbol and does not accept runId.',
})

const investmentResearchInput = z.preprocess(omitBlankFields, z.object({
  preset: z.enum(['research', 'team', 'series', 'management', 'question']).default('research'),
  symbol: z.string().optional().describe('Ticker or company name, e.g. NVDA, US.NVDA, 腾讯'),
  person: z.string().optional().describe('For preset=management: the executive/founder to focus on'),
  part: z.number().int().min(1).optional().describe('For preset=series: which part to continue'),
  question: z.string().trim().min(1).optional(),
})).refine(args => args.preset === 'question'
  ? args.question && args.person === undefined && args.part === undefined
  : args.symbol?.trim() && args.question === undefined, {
  message: 'Use question and optional symbol for the question preset. Memo presets require symbol and do not accept question.',
})

function postAgentsRun(event: H3Event | undefined, body: Record<string, unknown>) {
  const baseUrl = process.env.NUXT_PUBLIC_BASE_URL || 'http://localhost:3000'
  const sessionCookie = event ? getCookie(event, 'session') : undefined
  return fetch(`${baseUrl}/api/research/agents-run`, {
    signal: AbortSignal.timeout(SELF_FETCH_TIMEOUT_MS),
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(sessionCookie ? { cookie: `session=${sessionCookie}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

/** The snake_case keys are the names shown to the model and in chat. */
export function makeTools(client: ApiClient, arg?: MakeToolsArg) {
  const options = normalizeOptions(arg)
  return {
    'market_kline': tool({
      description:
        'Fetch candlestick (k-line) bars for a symbol. Use when the user asks for a chart, trend, or historical price. When moomoo cannot quote the symbol (no market permission, e.g. MY.*, or OpenD down), daily/weekly/monthly bars come from Yahoo instead: the result then has source "yahoo", delayed true and fallbackReason; say the data is delayed from Yahoo.',
      inputSchema: z.object({
        code: z.string().describe('moomoo symbol like US.NVDA, HK.00700, SH.600519'),
        ktype: z
          .enum(['1m', '3m', '5m', '15m', '30m', '60m', '1d', '1w', '1M'])
          .default('1d')
          .describe('candle interval'),
        num: z.number().int().min(1).max(1000).default(60).describe('how many bars'),
      }),
      execute: async ({ code, ktype, num }) => klineWithFallback(client, { code, ktype, num }),
    }),

    'market_snapshot': tool({
      description:
        'Fetch the latest quote snapshot for a symbol (last price, change, volume, etc.). When moomoo cannot quote the symbol (no market permission, e.g. MY.*, or OpenD down), the quote comes from Yahoo instead: the result then has source "yahoo", delayed true and fallbackReason; say the price is delayed from Yahoo.',
      inputSchema: z.object({ code: z.string() }),
      execute: async ({ code }) => snapshotWithFallback(client, { code }),
    }),

    'market_order_book': tool({
      description:
        'Fetch current bid/ask order-book depth for a symbol. Read-only. Use when the user asks about liquidity, spread, depth, or best bid/ask. The server performs the required temporary moomoo ORDER_BOOK subscription for this read.',
      inputSchema: z.object({
        code: z.string().describe('moomoo symbol like US.NVDA, HK.00700'),
        num: z.number().int().min(1).max(50).default(10).describe('depth levels per side'),
      }),
      execute: async ({ code, num }) => client.getOrderBook({ code, num }),
    }),

    'watchlist_list': tool({
      description: 'List the user\'s moomoo watchlist symbols.',
      inputSchema: z.object({ group: z.string().default('All') }),
      execute: async ({ group }) => ({ items: await client.listWatchlist({ group }) }),
    }),

    'watchlist_add': tool({
      description: 'Add a symbol to the user\'s watchlist.',
      inputSchema: z.object({
        code: z.string().describe('e.g. US.NVDA'),
        group: z.string().default('All'),
      }),
      execute: async (args) => client.addWatchlistItem(args),
    }),

    'watchlist_remove': tool({
      description: 'Remove a symbol from the user\'s watchlist.',
      inputSchema: z.object({
        code: z.string(),
        group: z.string().default('All'),
      }),
      execute: async (args) => client.removeWatchlistItem(args),
    }),

    'search_web': webSearchTool(options),

    'news_pulse': tool({
      description:
        'News for a STOCK plus the macro, sector, and peer/geopolitical news that explains WHY it moved '
        + '(Fed/rates, market-wide selloffs, competitors, supply-chain, commodities). Use for any stock news '
        + 'question: "what\'s the news on X", "why did X drop/rise", "news pulse", "latest on X". Returns three '
        + 'groups: ticker, macro, contextual. Summarize the result; do not dump every headline.',
      inputSchema: z.object({
        symbol: z.string(),
        companyName: z.string().optional(),
        maxResults: z.number().int().min(1).max(20).default(10),
      }),
      execute: async ({ symbol, companyName, maxResults }) =>
        getContextualNews({ symbol, companyName, maxResults }),
    }),

    'trade_accounts': tool({
      description: 'List the user\'s moomoo accounts (paper + live).',
      inputSchema: z.object({}),
      execute: async () => ({ accounts: await client.listAccounts() }),
    }),

    'trade_account_overview': tool({
      description:
        'Read-only account overview for moomoo accounts in one environment. Filters IPO-only accounts by default, fetches portfolio totals for each usable account, and aggregates cash, market value, and total assets. Use before sizing trades or when the user asks for account-level buying power/exposure.',
      inputSchema: z.object({
        trd_env: z.enum(['SIMULATE', 'REAL']).default('REAL'),
        include_ipo: z.boolean().default(false),
      }),
      execute: async ({ trd_env, include_ipo }) => {
        const accounts = await client.listAccounts()
        const usable = accounts.filter(account => account.trd_env === trd_env && (include_ipo || account.acc_role !== 'IPO'))
        const skipped = accounts
          .filter(account => account.trd_env === trd_env && !include_ipo && account.acc_role === 'IPO')
          .map(account => ({ acc_id: String(account.acc_id), reason: 'IPO account' }))
        const rows = []
        for (const account of usable) {
          const portfolio = await client.getPortfolio({ acc_id: String(account.acc_id), trd_env })
          rows.push({ account, portfolio })
        }
        const totals = rows.reduce(
          (sum, row) => ({
            cash: sum.cash + row.portfolio.cash,
            market_val: sum.market_val + row.portfolio.market_val,
            total_assets: sum.total_assets + row.portfolio.total_assets,
          }),
          { cash: 0, market_val: 0, total_assets: 0 },
        )
        // Group totals by the account settlement currency so we never present a
        // cross-currency sum as a single figure. `totals` above remains only a
        // naive same-unit sum — trust totals_by_currency when currencies differ.
        const totals_by_currency: Record<string, { cash: number; market_val: number; total_assets: number }> = {}
        for (const row of rows) {
          const cur = row.portfolio.currency ?? 'UNKNOWN'
          const bucket = totals_by_currency[cur] ?? { cash: 0, market_val: 0, total_assets: 0 }
          bucket.cash += row.portfolio.cash
          bucket.market_val += row.portfolio.market_val
          bucket.total_assets += row.portfolio.total_assets
          totals_by_currency[cur] = bucket
        }
        const currencies = Object.keys(totals_by_currency)
        const mixed_currency = currencies.filter(c => c !== 'UNKNOWN').length > 1
        // Native cash the user actually holds, aggregated across accounts. The
        // per-currency totals above are in the server's configured REPORTING
        // currency (MOOMOO_REPORT_CURRENCY — moomoo converts the scalars into
        // whatever we request); this map is the real per-currency cash. Report
        // cash from here, not from the reporting-currency totals.
        const native_cash_by_currency: Record<string, number> = {}
        for (const row of rows) {
          for (const [ccy, amt] of Object.entries(row.portfolio.cash_by_currency ?? {})) {
            native_cash_by_currency[ccy] = (native_cash_by_currency[ccy] ?? 0) + (amt || 0)
          }
        }
        return {
          trd_env,
          totals,
          totals_by_currency,
          native_cash_by_currency,
          currencies,
          mixed_currency,
          // Explicit guardrail for the model: don't add across currencies, and
          // don't present base-currency figures as native holdings.
          currency_note:
            'The totals fields are in the server\'s configured REPORTING currency, named in each account\'s `currency` field — moomoo converts its scalars into whatever currency the server requests, so this is a display unit we chose, not a currency the user necessarily holds. native_cash_by_currency is the actual cash held — report cash from it. Do not add amounts across currencies without convert_fx.',
          accounts: rows,
          skipped,
        }
      },
    }),

    'portfolio_mpt_analysis': tool({
      description:
        'Read-only Modern Portfolio Theory analysis of the user\'s aggregate portfolio. Use for portfolio expected return, volatility/risk, Sharpe ratio, efficient frontier, max-Sharpe/min-risk samples, and correlation heatmaps. It covers what is held now; positions already sold are left out. The tool can return a compact heatmap subset instead of the full matrix: pass symbols when the user names tickers, or choose subset=top_weight/lowest_correlation/highest_correlation with maxSymbols for a focused view.',
      inputSchema: z.object({
        view: z.enum(['summary', 'frontier', 'heatmap', 'full']).default('summary'),
        symbols: z.array(z.string()).optional().describe('Optional ticker subset for the heatmap, e.g. ["NVDA", "TLT"]. Use when the user asks about specific tickers.'),
        subset: z.enum(['top_weight', 'requested', 'lowest_correlation', 'highest_correlation', 'all']).default('top_weight').describe('How to choose a heatmap subset when symbols are omitted.'),
        maxSymbols: z.number().int().min(2).max(24).default(10).describe('Maximum tickers to include in the rendered heatmap subset.'),
        sampleLimit: z.number().int().min(0).max(160).default(80).describe('Maximum simulated portfolio points to include for chat frontier rendering.'),
        force: z.boolean().default(false).describe('Force-refresh the cached portfolio and price analysis. Use sparingly.'),
      }),
      execute: async ({ view, symbols, subset, maxSymbols, sampleLimit, force }) => {
        const [{ getPortfolioCorrelationCached }, { projectPortfolioMptAnalysis }] = await Promise.all([
          import('../lib/portfolio-correlation'),
          import('../lib/portfolio-mpt-analysis'),
        ])
        const result = await getPortfolioCorrelationCached({ force })
        return projectPortfolioMptAnalysis(result, { view, symbols, subset, maxSymbols, sampleLimit })
      },
    }),

    'value_stock': tool({
      description:
        'Compute a deterministic DCF valuation for a stock: fair value, margin of safety, '
        + '3 scenarios (optimistic/neutral/pessimistic), reverse-DCF implied growth, and multiples. '
        + 'Use when the user asks whether a stock is cheap/expensive or what it is worth.',
      inputSchema: z.object({ symbol: z.string() }),
      execute: async ({ symbol }) => {
        const baseUrl = process.env.NUXT_PUBLIC_BASE_URL || 'http://localhost:3000'
        const sessionCookie = options.event ? getCookie(options.event, 'session') : undefined
        const res = await fetch(`${baseUrl}/api/research/valuation?symbol=${encodeURIComponent(symbol)}`, {
          signal: AbortSignal.timeout(SELF_FETCH_TIMEOUT_MS),
          headers: {
            ...(sessionCookie ? { cookie: `session=${sessionCookie}` } : {}),
          },
        })
        if (!res.ok) {
          return { error: `valuation failed: ${res.status}` }
        }
        return await res.json()
      },
    }),

    'value_screen': tool({
      description:
        'Rank the user\'s moomoo watchlist by valuation margin of safety — find cheap stocks '
        + 'the user follows. Runs the deterministic DCF for every watchlist symbol and returns rows '
        + 'sorted by margin of safety descending (nulls/errors last): fair value, current price, '
        + 'margin of safety, data quality, and veto flag. Pass symbols to screen an explicit list '
        + 'instead of the watchlist. Use for "which of my stocks is cheapest", "screen my watchlist", '
        + '"any bargains I follow". Capped at 25 symbols per sweep.',
      inputSchema: z.object({
        symbols: z
          .array(z.string())
          .optional()
          .describe('Optional explicit symbols in moomoo form (US.NVDA, HK.00700); omit to screen the watchlist'),
      }),
      execute: async ({ symbols }) =>
        client.valuationScreen(symbols?.length ? { symbols } : {}),
    }),

    'earnings_release': tool({
      description:
        'The company\'s latest earnings press release (SEC 8-K Item 2.02, exhibit 99.1) as text, with the filing URLs. '
        + 'Holds what headline numbers hide: segment revenue and operating income (e.g. AWS), one-off and non-operating '
        + 'gains, FX and timing effects, operating cash flow vs capex, and management guidance. Use after an earnings '
        + 'report, or when asked why EPS/revenue/FCF moved. Explain each headline number by its driver and cite the '
        + 'filing URL. US SEC filers only.',
      inputSchema: z.object({
        symbol: z.string().describe('Ticker, e.g. AMZN or US.AMZN'),
      }),
      execute: async ({ symbol }) => {
        const { getLatestEarningsRelease } = await import('../lib/sec-edgar')
        return getLatestEarningsRelease(symbol)
      },
    }),

    'earnings_call_transcript': tool({
      description:
        'The earnings-call transcript: management\'s prepared remarks and the analyst Q&A, each turn with a sentiment '
        + 'score. Holds what the release does not: why a number moved in management\'s words, what analysts pushed on, '
        + 'and what management dodged. Defaults to the latest fiscal quarter (falls back one if not yet published); pass '
        + 'a FISCAL quarter like 2026Q2 for a specific call. Source: Alpha Vantage, free tier of 25 requests a day shared with '
        + 'estimate_revisions; answers are cached, and `quota.remaining` says what is left. Call it once per question, '
        + 'not per follow-up. US tickers only.',
      inputSchema: z.object({
        symbol: z.string().describe('Ticker, e.g. AMZN or US.AMZN'),
        quarter: z.string().regex(/^\d{4}Q[1-4]$/).optional().describe('Fiscal quarter as YYYYQn, e.g. 2026Q2; omit for the latest'),
      }),
      execute: async ({ symbol, quarter }) => {
        const { getEarningsCallTranscript } = await import('../lib/alpha-vantage')
        return getEarningsCallTranscript(symbol, quarter)
      },
    }),

    'estimate_revisions': tool({
      description:
        'How analyst consensus has moved: EPS and revenue consensus for upcoming quarters and years with the value '
        + '7/30/90 days ago and up/down revision counts, plus the consensus going into each of the last four prints '
        + '(including revenue consensus, which earnings_surprise lacks for past quarters). Use to tell whether the street '
        + 'is chasing a story up or quietly cutting numbers, and to judge a revenue beat or miss. Source: Alpha Vantage, '
        + 'shares the 25-a-day budget with earnings_call_transcript; cached 12 hours. US tickers only.',
      inputSchema: z.object({
        symbol: z.string().describe('Ticker, e.g. AMZN or US.AMZN'),
      }),
      execute: async ({ symbol }) => {
        const { getEstimateRevisions } = await import('../lib/alpha-vantage')
        return getEstimateRevisions(symbol)
      },
    }),

    'earnings_surprise': tool({
      description:
        'Reported vs consensus EPS (and revenue where available) for recent quarters, plus next-quarter consensus '
        + 'and estimate revisions, from Yahoo Finance. Use for "did X beat", "what did the street expect", or before '
        + 'judging a post-earnings move. A large EPS surprise is often a non-operating item; check earnings_release.',
      inputSchema: z.object({
        symbol: z.string().describe('Ticker, e.g. AMZN or US.AMZN'),
      }),
      execute: async ({ symbol }) => {
        const { getEarningsSurprise } = await import('../lib/earnings-surprise')
        return getEarningsSurprise(symbol)
      },
    }),

    'technical_analysis': tool({
      description:
        'Deterministic technical analysis of a symbol from daily OHLCV bars: SMA 20/50/200 ladder, '
        + 'EMA/MACD(12,26,9) with recent cross detection, RSI(14), Bollinger(20,2) %B and bandwidth, '
        + 'ATR(14) and ATR%, stochastic %K/%D, OBV trend, volume vs 20-day average, golden/death '
        + 'cross, swing support/resistance levels, and a signals array of honest rule-based readings '
        + '(bullish/bearish/neutral per indicator — not predictions). Use for "TA on NVDA", '
        + '"is TSLA overbought", "support levels for AAPL", or MACD/RSI/moving-average questions.',
      inputSchema: z.object({
        symbol: z.string().describe('Ticker, e.g. NVDA, US.NVDA, HK.00700'),
        lookback_days: z.number().int().min(250).max(1460).default(365)
          .describe('Calendar-day lookback for daily bars (min 250 so SMA200 can resolve)'),
      }),
      execute: async ({ symbol, lookback_days }) => {
        const { resolveSymbol, getDailyBars } = await import('../lib/yahoo')
        const { computeTechnicals } = await import('./research/technicals')
        const resolution = await resolveSymbol(symbol)
        if (resolution.status !== 'resolved') {
          return {
            error: `could not resolve symbol "${symbol}" (${resolution.status})`,
            ...(resolution.status === 'ambiguous' ? { candidates: resolution.candidates } : {}),
          }
        }
        // ~252 trading days per 365 calendar days; floor at 250 bars for SMA200.
        const barLimit = Math.min(1000, Math.max(250, Math.round(lookback_days * 252 / 365)))
        const bars = await getDailyBars(resolution.symbol, barLimit)
        if (!bars.length) {
          return { error: `no daily bars available for ${resolution.symbol}`, symbol: resolution.symbol }
        }
        return {
          symbol: resolution.symbol,
          name: resolution.name,
          bar_count: bars.length,
          snapshot: computeTechnicals(bars),
        }
      },
    }),

    'trade_portfolio': tool({
      description: 'Get positions and cash for an account. Read-only. Defaults to REAL.',
      inputSchema: z.object({
        acc_id: z.string(),
        trd_env: z.enum(['SIMULATE', 'REAL']).default('REAL'),
      }),
      // Echo the environment so the card can caption live vs paper honestly.
      execute: async (args) => ({ ...(await client.getPortfolio(args)), trd_env: args.trd_env, acc_id: args.acc_id }),
    }),

    'trade_orders': tool({
      description:
        'List orders for an account. With no date range: today\'s orders. Pass start/end (YYYY-MM-DD) ' +
        'for history ("what did I trade last week/month"; end defaults to today, start to 30 days before) ' +
        'and code to filter one symbol. Defaults to REAL. ' +
        'Skip accounts where acc_role is "IPO" — moomoo refuses this call on IPO accounts ' +
        '(422 with "does not support" message); pick a NORMAL acc_id from trade_accounts instead.',
      inputSchema: tradeHistoryInput,
      execute: async (args) => ({
        orders: isHistoryQuery(args) ? await client.listHistoryOrders(args) : await client.listOrders(args),
      }),
    }),

    'trade_fills': tool({
      description:
        'List fills (executed trades) for an account. With no date range: today\'s fills. Pass start/end ' +
        '(YYYY-MM-DD) for history ("what actually executed last month"; end defaults to today, start to ' +
        '30 days before) and code to filter one symbol. Defaults to REAL. ' +
        'Skip accounts where acc_role is "IPO" — moomoo refuses this call on IPO accounts ' +
        '(422 with "does not support" message); pick a NORMAL acc_id from trade_accounts instead.',
      inputSchema: tradeHistoryInput,
      execute: async (args) => ({
        fills: isHistoryQuery(args) ? await client.listHistoryFills(args) : await client.listFills(args),
      }),
    }),

    'trade_place_order': tool({
      description:
        'Place a paper trading order (default trd_env=SIMULATE). REFUSE to place live orders ' +
        '(trd_env=REAL) unless the latest user message includes the exact LIVE PLACE confirmation phrase. ' +
        'Order types: NORMAL (limit; price required), MARKET (price ignored), STOP (stop-market; trigger_price ' +
        'required), STOP_LIMIT (trigger_price + price, the limit once triggered), MARKET_IF_TOUCHED (trigger_price; ' +
        'a market order once the price touches it, e.g. a BUY below the market), LIMIT_IF_TOUCHED (trigger_price + ' +
        'price), TRAILING_STOP (trail_type + trail_value; the stop follows the price), TRAILING_STOP_LIMIT ' +
        '(trail_type + trail_value + trail_spread, the limit\'s distance from the stop). ' +
        'time_in_force: DAY (default) or GTC (good till cancelled; stays working on moomoo\'s servers across days). ' +
        'session (US stocks only): RTH (default, regular hours), ETH (pre/post market), OVERNIGHT, ALL. ' +
        'MARKET orders run in RTH only; OVERNIGHT and ALL take NORMAL (limit) orders only. ' +
        'PAPER (SIMULATE) accounts take only NORMAL and MARKET, DAY only, and no OVERNIGHT/ALL session; the api ' +
        'refuses anything else with a 422 — tell the user rather than retrying. ' +
        'The live phrase lists every setting: LIVE PLACE <SIDE> <QTY> <CODE> <TYPE>[ @ <price>][ TRIG <trigger>]' +
        '[ TRAIL <RATIO|AMOUNT> <value>][ SPREAD <spread>][ TIF GTC][ SESSION <session>] (DAY and RTH are left out). ' +
        'acc_id is optional for paper — server auto-picks the first SIMULATE account if omitted.',
      inputSchema: z.object({
        code: z.string().describe('moomoo symbol like US.NVDA, HK.00700'),
        side: z.enum(['BUY', 'SELL']),
        qty: z.number().int().min(1),
        price: z.number().optional().describe('Limit price. Required for NORMAL, STOP_LIMIT and LIMIT_IF_TOUCHED; ignored for every other type.'),
        order_type: orderTypeSchema.default('NORMAL'),
        trigger_price: z.number().optional().describe('Trigger price. Required for STOP, STOP_LIMIT, MARKET_IF_TOUCHED and LIMIT_IF_TOUCHED; ignored otherwise. For a SELL stop-loss it sits below the market; for a BUY stop above.'),
        trail_type: trailTypeSchema.optional().describe('Trailing orders only: RATIO (trail_value is a percent, 5 = 5%) or AMOUNT (a price distance).'),
        trail_value: z.number().positive().optional().describe('Trailing orders only: how far the stop follows the price.'),
        trail_spread: z.number().min(0).optional().describe('TRAILING_STOP_LIMIT only: the limit price\'s distance from the stop.'),
        time_in_force: timeInForceSchema.default('DAY').describe('DAY (default) or GTC. Paper accounts take DAY only.'),
        session: sessionSchema.default('RTH').describe('US stocks only. RTH (default), ETH, OVERNIGHT or ALL. Paper accounts have no OVERNIGHT/ALL.'),
        trd_env: z.enum(['SIMULATE', 'REAL']).default('SIMULATE'),
        acc_id: z.string().optional(),
        live_confirmation: z.string().optional().describe('Required only for REAL orders. Must exactly match the LIVE PLACE phrase typed by the user in the latest message.'),
      }),
      execute: async (args) => {
        const { live_confirmation, ...order } = args
        assertLiveTradeConfirmed({
          trd_env: order.trd_env,
          expected: expectedLivePlaceConfirmation(order),
          provided: live_confirmation,
          latestUserText: options.latestUserText,
        })
        const result = await onceForPhrase(options, order.trd_env, expectedLivePlaceConfirmation(order), () => client.placeOrder(order))
        // Best-effort paper-orders ledger row. recordPaperOrder never throws
        // — a ledger failure must not fail the order the user just placed.
        if (order.trd_env !== 'REAL') {
          const { recordPaperOrder } = await import('../lib/paper-orders')
          await recordPaperOrder({
            source: 'chat',
            moomooOrderId: result.order_id,
            accId: result.acc_id,
            symbol: result.code,
            side: result.side,
            qty: result.qty,
            price: result.price,
            orderType: order.order_type,
            trdEnv: 'SIMULATE',
            status: result.status,
            raw: result as unknown as Record<string, unknown>,
          })
        }
        return result
      },
    }),

    'trade_propose_order': tool({
      description:
        'Queue an order for the owner to approve on the Orders page (/orders, Approvals tab). Nothing is placed and no ' +
        'confirmation phrase is needed: the owner reviews, edits and approves it there, and only then is it sent. ' +
        'PREFER this over trade_place_order for anything meant to run overnight or while the owner is away (US hours ' +
        'are night in Malaysia; moomoo holds a US order placed off-market and releases it at the open), for live ' +
        'orders the owner has not spelled out with the LIVE PLACE phrase, and whenever the owner says "queue", ' +
        '"propose" or "set up". Takes the same order settings as trade_place_order with the same rules (paper: NORMAL ' +
        'and MARKET, DAY only, no OVERNIGHT/ALL). acc_id is required for REAL; for paper it may be left out (the ' +
        'first paper account is used). The proposal expires after 24 hours if not approved. Put the reason in rationale.',
      inputSchema: z.object({
        code: z.string().describe('moomoo symbol like US.NVDA, HK.00700'),
        side: z.enum(['BUY', 'SELL']),
        qty: z.number().int().min(1),
        price: z.number().positive().optional().describe('Limit price. Required for NORMAL, STOP_LIMIT and LIMIT_IF_TOUCHED.'),
        order_type: orderTypeSchema.default('NORMAL'),
        trigger_price: z.number().positive().optional().describe('Required for STOP, STOP_LIMIT, MARKET_IF_TOUCHED and LIMIT_IF_TOUCHED.'),
        trail_type: trailTypeSchema.optional().describe('Trailing orders only: RATIO (percent) or AMOUNT.'),
        trail_value: z.number().positive().optional(),
        trail_spread: z.number().min(0).optional().describe('TRAILING_STOP_LIMIT only.'),
        time_in_force: timeInForceSchema.default('DAY'),
        session: sessionSchema.default('RTH'),
        trd_env: z.enum(['SIMULATE', 'REAL']).default('SIMULATE'),
        acc_id: z.string().optional().describe('Required for REAL. From trade_accounts; never an IPO account.'),
        rationale: z.string().max(2000).optional().describe('One or two sentences the owner reads when approving.'),
      }),
      execute: async (args) => {
        const { createProposal, drizzleProposalStore } = await import('../lib/order-proposals')
        const p = await createProposal({
          source: 'chat',
          accId: args.acc_id ?? null,
          trdEnv: args.trd_env,
          symbol: args.code,
          side: args.side,
          qty: args.qty,
          orderType: args.order_type,
          price: args.price,
          triggerPrice: args.trigger_price,
          trailType: args.trail_type,
          trailValue: args.trail_value,
          trailSpread: args.trail_spread,
          timeInForce: args.time_in_force,
          session: args.session,
          rationale: args.rationale,
        }, drizzleProposalStore()).catch((e: unknown) => {
          const err = e as { statusMessage?: string; message?: string }
          throw new Error(err.statusMessage || err.message || 'could not queue the order')
        })
        return {
          status: p.status,
          symbol: p.symbol,
          side: p.side,
          qty: p.qty,
          order_type: p.orderType,
          trd_env: p.trdEnv,
          expires_at: p.expiresAt,
          approve_at: '/orders?tab=approvals',
        }
      },
    }),

    'trade_modify_order': tool({
      description:
        'Modify an existing order\'s price, quantity, trigger price (STOP, STOP_LIMIT, MARKET_IF_TOUCHED, LIMIT_IF_TOUCHED) ' +
        'and/or trail (TRAILING_STOP, TRAILING_STOP_LIMIT; trail_type and trail_value go together). acc_id required. ' +
        'trd_env defaults to SIMULATE. REAL modifies require an exact LIVE MODIFY confirmation phrase in the latest user ' +
        'message: LIVE MODIFY <ORDER_ID>[ PRICE <p>][ QTY <q>][ TRIG <t>][ TRAIL <RATIO|AMOUNT> <value>][ SPREAD <s>].',
      inputSchema: z.object({
        order_id: z.string(),
        acc_id: z.string(),
        price: z.number().optional(),
        qty: z.number().int().optional(),
        trigger_price: z.number().optional().describe('New trigger price, only meaningful for STOP, STOP_LIMIT, MARKET_IF_TOUCHED and LIMIT_IF_TOUCHED orders.'),
        trail_type: trailTypeSchema.optional().describe('New trail type for a trailing order; send with trail_value.'),
        trail_value: z.number().positive().optional().describe('New trail for a trailing order; send with trail_type.'),
        trail_spread: z.number().min(0).optional().describe('New spread for a TRAILING_STOP_LIMIT order.'),
        trd_env: z.enum(['SIMULATE', 'REAL']).default('SIMULATE'),
        live_confirmation: z.string().optional().describe('Required only for REAL order modifies. Must exactly match the LIVE MODIFY phrase typed by the user in the latest message.'),
      }),
      execute: async (args) => {
        const { live_confirmation, ...modify } = args
        assertLiveTradeConfirmed({
          trd_env: modify.trd_env,
          expected: expectedLiveModifyConfirmation(modify),
          provided: live_confirmation,
          latestUserText: options.latestUserText,
        })
        return client.modifyOrder(modify)
      },
    }),

    'trade_cancel_order': tool({
      description: 'Cancel an existing order by order_id. acc_id required. REAL cancels require an exact LIVE CANCEL confirmation phrase in the latest user message.',
      inputSchema: z.object({
        order_id: z.string(),
        acc_id: z.string(),
        trd_env: z.enum(['SIMULATE', 'REAL']).default('SIMULATE'),
        live_confirmation: z.string().optional().describe('Required only for REAL order cancels. Must exactly match the LIVE CANCEL phrase typed by the user in the latest message.'),
      }),
      execute: async (args) => {
        const { live_confirmation, ...cancel } = args
        assertLiveTradeConfirmed({
          trd_env: cancel.trd_env,
          expected: expectedLiveCancelConfirmation(cancel),
          provided: live_confirmation,
          latestUserText: options.latestUserText,
        })
        return client.cancelOrder(cancel)
      },
    }),

    // --- Algo trading (paper-only, kill-gated) ----------------------------

    'algo_list': tool({
      description:
        'List the user\'s authored algo strategies. Use this when they ask "what strategies do I have", "show my algos", or before backtesting/enabling so you have an id.',
      inputSchema: z.object({}),
      execute: async () => {
        const { getAlgoApi } = await import('./http')
        return { strategies: await getAlgoApi().listStrategies() }
      },
    }),

    'algo_backtest': tool({
      description:
        'Run a backtest of a strategy against the last N daily bars of its configured symbol. Returns equity curve, trades, and metrics (PnL, win-rate, max-DD, Sharpe). Pure read — no orders are placed.',
      inputSchema: z.object({
        strategy_id: z.string().describe('uuid of the strategy from algo_list'),
        bars: z.number().int().min(10).max(2000).default(200),
      }),
      execute: async ({ strategy_id, bars }) => {
        const { getAlgoApi } = await import('./http')
        return getAlgoApi().backtest(strategy_id, { bars })
      },
    }),

    'algo_recent_signals': tool({
      description:
        'Recent live-tick signals emitted by the scheduler. Each signal is a paper-trade attempt the strategy fired on its cadence — order_id is set if the paper order placed, error explains why it didn\'t.',
      inputSchema: z.object({
        strategy_id: z.string().optional().describe('omit to see signals across all strategies'),
        limit: z.number().int().min(1).max(200).default(20),
      }),
      execute: async ({ strategy_id, limit }) => {
        const { getAlgoApi } = await import('./http')
        return { signals: await getAlgoApi().listSignals({ strategy_id, limit }) }
      },
    }),

    'algo_state': tool({
      description:
        'Algo system state: whether the kill switch is active and which strategies are currently enabled (live).',
      inputSchema: z.object({}),
      execute: async () => {
        const { getAlgoApi } = await import('./http')
        return getAlgoApi().state()
      },
    }),

    'algo_kill': tool({
      description:
        'EMERGENCY: activate the global kill switch. Live ticks still run and signals still get logged, but no orders will be placed until algo_unkill. Use this when the user says "stop", "kill all", "halt the algos", or after seeing a signal sequence go wrong.',
      inputSchema: z.object({}),
      execute: async () => {
        const { getAlgoApi } = await import('./http')
        return getAlgoApi().kill()
      },
    }),

    'algo_unkill': tool({
      description:
        'Release the global kill switch. Strategies that were already enabled will resume placing paper orders on their cadence.',
      inputSchema: z.object({}),
      execute: async () => {
        const { getAlgoApi } = await import('./http')
        return getAlgoApi().unkill()
      },
    }),

    // --- Research (TradingAgents multi-agent debate) ---------------------

    'research_start': tool({
      description:
        'Start a research run (the multi-agent analyst → debate → trader → risk pipeline) on a symbol ASYNCHRONOUSLY. Returns immediately with a runId; the run finishes in the background (it takes minutes) and the user gets a browser notification. Use this when the user asks to "research X", "kick off analysis on X", or wants to keep chatting while it runs. Use agents_debate instead when the user wants to watch the debate stream inline now, or when you need the verdict in this turn (before recommending a buy).',
      inputSchema: z.object({
        symbol: z.string().describe('Ticker symbol, e.g. AAPL or US.NVDA'),
        max_debate_rounds: z.number().int().min(1).max(3).default(1),
        deep_thinking: z.boolean().default(true),
      }),
      execute: async (args) => {
        const res = await postAgentsRun(options.event, args)
        if (res.status === 409) {
          const body = await res.json().catch(() => ({})) as { data?: { run_id?: string } }
          return { status: 'already_running', runId: body?.data?.run_id ?? null, symbol: args.symbol }
        }
        if (!res.ok) {
          return { status: 'error', error: `research start failed: ${await failureReason(res)}`, symbol: args.symbol }
        }
        const body = await res.json() as { runId: string; status: string; symbol: string }
        return {
          ...body,
          message: `Research started for ${body.symbol}. You'll get a browser notification when it's done; I can pull the assessment with research_get once it completes.`,
        }
      },
    }),

    'research_get': tool({
      description:
        `Read stored research without starting a run. Use view=history with symbol only for up to 20 past attempts, confidence trend and thesis staleness after 21 days. History never qualifies for seven-day debate reuse. The default view=verdict returns the assessment. Pass runId if you have it (e.g. from an auto-injected recent-run hint or research_start), otherwise pass symbol to get that ticker's latest completed run. Returns the same verdict agents_debate does: rating, owner_verdict (${Object.keys(OWNER_VERDICT_LABEL).join('/')} for the user's own position, or null), rating_cap ({original_rating, reason} when the valuation check lowered the rating), confidence (the probability confidence_measures describes, over 7 trading days, not conviction in the thesis), valuation, bull_case, bear_case, risk_dissent, a shortened rationale, run_url (the page with the full text) and age_days (elapsed days since the run finished, including fractions). latest_attempt is a newer run for the symbol that failed or is still running. A run with no decision comes back with rating null and no_verdict_reason, so this is also how to answer "is it done yet" after research_start. Use this whenever the user references a ticker that has a recent run, and before agents_debate when you are about to recommend a buy: reuse only a complete verdict with within_7_days true (at most seven elapsed days). Check the verdict when a recent-run hint gives only a rounded age.`,
      inputSchema: researchGetInput,
      execute: async (input) => {
        const { view, runId, symbol } = researchGetInput.parse(input)
        const { getOwnerId } = await import('../db/repo')
        const userId = await getOwnerId()
        if (view === 'history' && symbol) {
          const { resolveSymbol } = await import('../lib/yahoo')
          const { buildThesisSummary } = await import('./research/thesis')
          const resolution = await resolveSymbol(symbol)
          const summary = await buildThesisSummary(userId, resolution.status === 'resolved' ? resolution.symbol : symbol)
          return {
            ...summary,
            view: 'history',
            debate_rule: 'History does not count toward the seven-day debate rule. Call research_get with view=verdict and symbol for the latest verdict.',
          }
        }
        const { getRunVerdict, getLatestRunForSymbol, getLatestAttemptForSymbol } = await import('../lib/agents/runs-query')
        if (runId) return await getRunVerdict(userId, runId) ?? { error: 'run not found', runId }
        if (!symbol) return { error: 'pass runId or symbol' }

        const latest = await getLatestRunForSymbol(userId, symbol) ?? await latestRunUnderResolvedSymbol(userId, symbol)
        const attempt = await getLatestAttemptForSymbol(userId, latest?.symbol ?? symbol)
        const cited = latest?.runId ?? attempt?.runId
        if (!cited) return { error: 'no research run found for symbol', symbol }
        const verdict = await getRunVerdict(userId, cited)
        if (!verdict) return { error: 'run not found', runId: cited }
        // The verdict is the latest complete run's; a newer run that failed or
        // is still going is reported beside it, not in its place.
        return attempt && attempt.runId !== cited ? { ...verdict, latest_attempt: attempt } : verdict
      },
    }),

    'investment_research': tool({
      description:
        'Gather company research without starting an agents debate. Memo presets require symbol. research builds a balanced eight-section memo, team compares four perspectives, series supports part, and management supports person and a biography search. For one pointed investment question use preset=question with question and optional symbol only. This gathers lightweight context and works without a ticker.',
      inputSchema: investmentResearchInput,
      execute: async (input) => {
        const { preset, symbol, question, person, part } = investmentResearchInput.parse(input)
        const baseUrl = process.env.NUXT_PUBLIC_BASE_URL || 'http://localhost:3000'
        const cookie = options.event ? getCookie(options.event, 'session') : undefined
        const sessionCookie = cookie ? `session=${cookie}` : undefined
        if (preset === 'question') {
          const { gatherDypContext } = await import('./research/dyp')
          return gatherDypContext({ question: question!, symbol, baseUrl, sessionCookie })
        }
        const { getOwnerId } = await import('../db/repo')
        const { buildResearchDossier } = await import('./research/dossier')
        return buildResearchDossier(symbol!, { preset, person, part, userId: await getOwnerId(), baseUrl, sessionCookie })
      },
    }),

    'agents_debate': tool({
      description:
        `Run the TradingAgents multi-agent pipeline (analysts → bull/bear debate → trader → risk gate) on a symbol. Streams progress; returns one compact verdict: rating, owner_verdict (${Object.keys(OWNER_VERDICT_LABEL).join('/')} for the user's own position, or null when the run had no owner context), rating_cap ({original_rating, reason} when the valuation check lowered the rating), confidence (the probability confidence_measures describes, over 7 trading days, not conviction in the thesis), valuation, bull_case, bear_case, risk_dissent, a shortened rationale and run_url, the page with the full text. rating null with no_verdict_reason means the run reached no decision. A run takes minutes, not seconds, and costs many times a normal reply, so tell the user in one line that it is starting before you call it. Use when the user wants the agents to deliberate on a ticker. Also call it, without being asked, before recommending that the user buy or add to a specific stock, unless the research_get verdict view shows a complete run for it with within_7_days true (at most seven elapsed days). Never one call per row of a screen: 1 per turn, for your top pick.`,
      inputSchema: z.object({
        symbol: z.string().describe('Ticker symbol, e.g. AAPL or US.NVDA'),
        max_debate_rounds: z.number().int().min(1).max(3).default(1),
        deep_thinking: z.boolean().default(true),
      }),
      // Async generator: each yield is sent as a preliminary
      // `tool-output-available` frame, which keeps the chat stream moving
      // during the run and drives AgentsDebateCard's node timeline. The SDK
      // takes the LAST YIELD as the final output the LLM consumes and drops
      // the return value, so every outcome, errors included, is yielded. The
      // node events are progress for the card, so only the yields before the
      // last carry them; the last is the verdict research_get would return.
      execute: async function* (args, { abortSignal }) {
        const events: Array<{ type: 'node-start'; node: string }> = []
        yield { events: [...events] }

        const res = await postAgentsRun(options.event, { ...args, origin: 'chat' })
        let runId: string
        if (res.status === 409) {
          // A run is already in flight for this symbol; report on that one.
          const body = await res.json().catch(() => ({})) as { data?: { run_id?: string | null } }
          if (!body.data?.run_id) {
            yield { error: 'a run is already in progress for this symbol' }
            return
          }
          runId = body.data.run_id
        }
        else if (!res.ok) {
          yield { error: `run could not start: ${await failureReason(res)}` }
          return
        }
        else {
          runId = (await res.json() as { runId: string }).runId
        }

        const { tailRun } = await import('../lib/agents/run-events')
        let failure: string | null = null
        for await (const frame of tailRun(runId, { signal: abortSignal })) {
          if (frame.kind === 'end') {
            if (frame.status !== 'complete') failure = `run ${frame.status}: ${frame.error ?? 'no reason recorded'}`
            break
          }
          if (frame.event.type === 'node-start') events.push({ type: 'node-start', node: frame.event.node })
          yield { runId, events: [...events] }
        }

        // The tee stores the decision, the final state and every event before
        // the terminal status, so the run is fully readable once the tail ends.
        const { getOwnerId } = await import('../db/repo')
        const { getRunVerdict } = await import('../lib/agents/runs-query')
        const verdict = await getRunVerdict(await getOwnerId(), runId) ?? { runId, rating: null }
        const error = failure ?? (verdict.rating === null ? 'no decision emitted' : null)
        yield error ? { ...verdict, error } : verdict
      },
    }),

    'investment_portfolio': tool({
      description:
        'THE DEFAULT for any unqualified portfolio question: "check my portfolio", "how am I doing", ' +
        '"how did my portfolio do overnight/today", "what moved", "what do I hold", "what is my ' +
        'portfolio worth". Returns the user\'s INVESTMENTS layer — moomoo LIVE positions only (never ' +
        'paper, never Ghostfolio) — with per-position day change vs previous close, since-cost ' +
        'unrealized P&L, per-currency totals in the currency actually held, and one FX-blended ' +
        'total_day_change_pct that is directly comparable to an index move. ' +
        'Lead with total_day_change_pct for "how did I do today" and pair it with unrealized P&L for ' +
        '"am I up overall". Amounts in by_currency are NATIVE — never add them together; the blended ' +
        'total_*_reporting figures are already FX-converted into reporting_currency. ' +
        'day_change_coverage_pct is the share of market value the day change actually covers: some ' +
        'holdings are in markets the account has no quote entitlement for and have no previous close. ' +
        'When it is below 100, say so and name day_change_missing_symbols — quoting the day change as ' +
        'if it covered everything overstates it. ' +
        'If status is "unavailable" the moomoo live account could not be read: say so plainly and DO ' +
        'NOT substitute net worth (portfolio_performance / Ghostfolio) — those measure a different ' +
        'thing. Always surface anything in caveats.',
      inputSchema: z.object({}),
      execute: async () => {
        const { getInvestmentPortfolio } = await import('../lib/investment-portfolio')
        return getInvestmentPortfolio()
      },
    }),

    'investment_performance': tool({
      description:
        'History of the INVESTMENTS layer over time (moomoo live), from stored daily snapshots: ' +
        'market value / cost basis / unrealized P&L per snapshot, plus the largest fall in value and 1/7/30-day ' +
        'changes. Use for "how have my investments done this week/month", "am I up since I started". ' +
        'For today only, use investment_portfolio instead; for total net ' +
        'worth over time, use portfolio_performance. ' +
        'CRITICAL: valueChangePct, valueChangeByPeriodPct and largestValueFallPct are NOT returns or a drawdown — depositing money or buying more raises market ' +
        'value too, and selling lowers it. Check flowsDetected and costBasisChangePct first: when flowsDetected is true, say ' +
        'plainly that part of the change is new money, and lean on unrealizedPlPctFirst vs ' +
        'unrealizedPlPctLast, which are flow-neutral. If count is 0 there is no history yet — ' +
        'snapshots are captured daily and the curve builds up over time.',
      inputSchema: z.object({
        days: z.number().int().min(1).max(3650).default(365).describe('lookback window in days'),
      }),
      execute: async ({ days }) => {
        const { getInvestmentPerformance } = await import('../lib/investment-history')
        return getInvestmentPerformance({ days })
      },
    }),

    'holdings_context': tool({
      description:
        "Get the user's current holdings for a symbol with moomoo as broker data and Ghostfolio as tracker/reconciliation data. Returns broker_quantity (moomoo live), paper_quantity (moomoo paper), tracker_quantity (Ghostfolio), owned_quantity, reconciliation status, allocation % of net worth, and cash. In each position avg_cost, current_price and market_value share that position's currency; compare amounts across positions only after converting. Use when the user asks vague questions like 'how many NVDA shares do I have', 'what's my NVDA exposure', 'do I already own X', or before recommending a trade size. Check answer_source before citing owned_quantity. Label a tracker fallback as unverified by the live broker. Never add tracker_quantity to broker_quantity; if they differ, explain it as a reconciliation mismatch. If Ghostfolio is misconfigured the response will indicate that explicitly via ghostfolio_status — surface it to the user.",
      inputSchema: z.object({
        symbol: z.string().describe('moomoo-style symbol like US.NVDA'),
      }),
      execute: async ({ symbol }) => {
        const { getHoldingForSymbol } = await import('../lib/holdings')
        return getHoldingForSymbol(symbol)
      },
    }),
    'convert_fx': tool({
      description:
        "Convert an amount between currencies using live Yahoo FX rates (cached 1h). Useful when reasoning across the user's MYR / USD / HKD holdings. Returns the converted amount + the rate used. If the pair can't be resolved, returns rate: null and the agent should explicitly tell the user.",
      inputSchema: z.object({
        amount: z.number(),
        from: z.string().describe('ISO 4217 like USD, MYR, HKD'),
        to: z.string().describe('ISO 4217 like USD, MYR, HKD'),
      }),
      execute: async ({ amount, from, to }) => {
        const { getFxRate } = await import('../lib/yahoo')
        const rate = await getFxRate(from, to)
        if (rate == null) return { ok: false, rate: null, converted: null, from, to }
        return { ok: true, rate, converted: amount * rate, from, to }
      },
    }),

    'usage_summary': tool({
      description:
        'Recent LLM usage summary: total cost today/week (agents debates included, as source agents-debate; unpricedCalls counts calls with no price, which are not in the cost), breakdown by source, plus today\'s Alpha Vantage request quota (dataQuotas.alphaVantage). Use when the user asks "how much have I spent", "is research expensive" or how many data calls are left.',
      inputSchema: z.object({}),
      execute: async () => {
        const { getLlmUsageSummary, getOwnerId } = await import('../db/repo')
        const { getAlphaVantageQuota } = await import('../lib/alpha-vantage')
        const { getNotificationSettings } = await import('../lib/notification-settings')
        const [ownerId, { timezone }] = await Promise.all([getOwnerId(), getNotificationSettings()])
        const [llm, alphaVantage] = await Promise.all([getLlmUsageSummary(ownerId, timezone), getAlphaVantageQuota()])
        return { ...llm, dataQuotas: { alphaVantage } }
      },
    }),

    // --- Persistence & history -------------------------------------------

    'portfolio_performance': tool({
      description:
        'NET WORTH history — NOT investment performance. Daily snapshots of the user\'s total net worth ' +
        '(Ghostfolio: every account, cash and non-investment assets included), plus ' +
        'netWorthChangePct since the first snapshot, largestNetWorthFallPct from an earlier high and ' +
        'the 1/7/30-day change. Deposits and withdrawals are in every one of these figures and are not ' +
        'recorded separately, so a rise may be new money: say so when you quote one, and never call it ' +
        'a return, gain or profit. Use ONLY when the user asks about net worth or total assets over ' +
        'time. For "how has my portfolio done", "am I up", "what moved" use investment_portfolio ' +
        '(day change and P&L on what is held now) or investment_performance (how that moved over ' +
        'time); for the whole tracked portfolio over a range use ghostfolio_read with view ' +
        'get_portfolio_performance. If stats.count is 0 there is no history yet — tell the user ' +
        'snapshots are captured daily (or via the portfolio page\'s capture button).',
      inputSchema: z.object({
        days: z.number().int().min(1).max(3650).default(365).describe('lookback window in days'),
      }),
      execute: async ({ days }) => {
        const { getPortfolioPerformance } = await import('../lib/portfolio-history')
        return getPortfolioPerformance({ days })
      },
    }),

    // --- Financial plan (the /portfolio plan tab) ----------------------------

    'planning_get': tool({
      description:
        'The user\'s financial plan, the same as the /portfolio plan tab: target allocation (ideal wealth distribution by bucket: cash, equity, bond, crypto, real_estate, commodity, other) against actual, the buy/sell amount per bucket, emergency-fund and other goals, concentration, liabilities, monthly cashflow and savings rate. Percentages are of investable_total: net worth less the locked holdings, which are listed under locked. inputs holds the editable values the rest does not show, "not set" where the user has entered none; liabilities and cashflow items carry the ids planning_update needs. Call before suggesting or making any plan change.',
      inputSchema: z.object({
        force: z.boolean().default(false).describe('Re-read the portfolio instead of the cached copy.'),
      }),
      execute: async ({ force }) => {
        const [{ getFullPortfolioCached }, { getPlanningSettings }, { buildPlanningSummary }, { planForChat }] = await Promise.all([
          import('../lib/portfolio-cache'),
          import('../lib/planning-settings'),
          import('../lib/planning'),
          import('../lib/planning-assistant'),
        ])
        const [portfolio, settings] = await Promise.all([getFullPortfolioCached({ force }), getPlanningSettings()])
        return planForChat(buildPlanningSummary(portfolio, settings), settings)
      },
    }),

    'planning_update': tool({
      description:
        'Change the user\'s financial plan settings: target allocation, monthly expenses, emergency-fund months, monthly contribution, liabilities, cashflow items and the locked holdings (locked_symbols). Call only when the user asks for a change, or agrees to one you proposed; to suggest a target model, describe it and wait for a yes. Send only the fields that change: target_model merges into the current model and must then total 100% (set every bucket you move money between). Upserts with an id replace that row; without one they add a row. It saves at once and returns each change with its before and after value: tell the user what changed, and to undo, call it again with the before values. It never places orders; for trades, use portfolio_rebalance_plan and then trade_place_order.',
      inputSchema: z.object({
        target_model: z.array(z.object({
          key: z.enum(['cash', 'equity', 'bond', 'crypto', 'real_estate', 'commodity', 'other']),
          target_pct: z.number().min(0).max(100),
        })).optional().describe('Buckets to set, e.g. [{key:"equity",target_pct:70},{key:"bond",target_pct:20}]'),
        monthly_expenses: z.number().min(0).optional(),
        emergency_fund_months: z.number().min(0).max(36).optional(),
        monthly_contribution: z.number().min(0).optional().describe('How much the user invests each month'),
        upsert_liabilities: z.array(z.object({
          id: z.string().optional(),
          name: z.string().min(1),
          balance: z.number().positive(),
          interest_rate_pct: z.number().min(0).max(100),
          minimum_payment: z.number().min(0),
        })).optional(),
        remove_liability_ids: z.array(z.string()).optional(),
        upsert_cashflow_items: z.array(z.object({
          id: z.string().optional(),
          name: z.string().min(1),
          kind: z.enum(['income', 'expense', 'saving']),
          amount: z.number().positive().describe('Monthly amount in the base currency'),
        })).optional(),
        remove_cashflow_ids: z.array(z.string()).optional(),
        locked_symbols: z.array(z.string().min(1)).optional().describe('Holdings the owner cannot or will not trade, such as a pension. Replaces the whole list: send every symbol that stays locked, [] to unlock all. Locked holdings count toward net worth and are left out of allocation, concentration and rebalance trades.'),
      }),
      execute: async (patch) => {
        const [{ getFullPortfolioCached }, { getPlanningSettings, savePlanningSettings }, { buildPlanningSummary }, { applyPlanningPatch }] = await Promise.all([
          import('../lib/portfolio-cache'),
          import('../lib/planning-settings'),
          import('../lib/planning'),
          import('../lib/planning-assistant'),
        ])
        const out = applyPlanningPatch(await getPlanningSettings(), patch)
        if ('error' in out) return { error: out.error }
        if (!out.changes.length) return { saved: false, changes: [], message: 'Nothing changed: the plan already has these values.' }
        const saved = await savePlanningSettings(out.next)
        const summary = buildPlanningSummary(await getFullPortfolioCached(), saved)
        return { saved: true, changes: out.changes, allocation_rows: summary.allocation_rows, goals: summary.goals }
      },
    }),

    'portfolio_rebalance_plan': tool({
      description:
        'Whole-lot trades in the live broker account that move the portfolio toward the saved target allocation. mode=full buys and sells every bucket to its target; mode=contribute_only spends new money (the monthly contribution unless contribution is given) on underweight buckets and never sells, which avoids realising gains. A bucket\'s amount is split over its largest broker holdings by size, or in equal parts over the candidates given for it, in whole lots; what is left then buys one more lot at a time of whichever of those is furthest behind its part, then of the bucket\'s next-largest holdings, until no lot fits. allocation_rule states this in one sentence. Each trade has shares (always a multiple of lot_size, the board lot: 1 for US shares, 100 on Bursa Malaysia), price, currency, fx_rate, value_native (in that currency) and value (base currency). skipped lists what could not trade and why (below_one_lot carries lot_size and one_lot, the base-currency cost of one lot; lot_size_unknown is a market such as Hong Kong, where the lot differs by stock and is not known here); buckets[].instruments is how many symbols the bucket could trade; unallocated is contribution no trade spends, because it is less than any remaining lot costs or every bucket is at its target; currencies[].buy against broker_cash shows what must be converted; fetched_at is when prices were read. Locked holdings are never traded. Read-only: it places nothing. Present the trades as a plan; place any only when the user asks, one at a time with trade_place_order (paper unless they say live).',
      inputSchema: z.object({
        mode: z.enum(['full', 'contribute_only']).default('contribute_only'),
        contribution: z.number().min(0).optional().describe('contribute_only: the amount to invest, in the base currency'),
        maxPerBucket: z.number().int().min(1).max(20).default(3).describe('Split each bucket over this many of its largest holdings. Leftover money can still buy one lot of a smaller holding.'),
        candidates: z.array(z.object({
          symbol: z.string().min(1),
          bucket: z.enum(['equity', 'bond', 'crypto', 'real_estate', 'commodity', 'other']).optional().describe('Required for a symbol the broker account does not hold'),
        })).max(20).optional().describe('Symbols to trade in place of the holdings of their bucket, in equal parts, e.g. [{symbol:"VOO",bucket:"equity"}]. Any the broker cannot trade come back in skipped with the reason.'),
      }),
      execute: async ({ mode, contribution, maxPerBucket, candidates }) => {
        const [{ getFullPortfolioCached }, { getPlanningSettings }, { buildPlanningSummary }, { buildRebalancePlan }, { loadRebalanceInputs }] = await Promise.all([
          import('../lib/portfolio-cache'),
          import('../lib/planning-settings'),
          import('../lib/planning'),
          import('../lib/planning-assistant'),
          import('../lib/rebalance-inputs'),
        ])
        const [portfolio, settings] = await Promise.all([getFullPortfolioCached(), getPlanningSettings()])
        const summary = buildPlanningSummary(portfolio, settings)
        const inputs = await loadRebalanceInputs(portfolio, summary, candidates ?? [])
        return buildRebalancePlan(summary, inputs, mode === 'full'
          ? { mode, maxPerBucket }
          : { mode, contribution: contribution ?? settings.monthly_contribution, maxPerBucket })
      },
    }),

    // --- Price alerts (the alerts:evaluate scheduled task, every minute) -----

    'alert_create': tool({
      description:
        'Create a price alert the server watches for the user — "notify me when NVDA hits 150" → price_above 150 if NVDA is below 150 now, price_below 150 if it is above (an alert whose condition already holds is refused with the current price, so pick the direction from it); "tell me if TSLA drops below 200" → price_below; "ping me if AAPL moves more than 3% today" → pct_move_day with threshold 3. The alert fires once when the condition crosses: an email (if a recipient is set in Settings → Notifications) and a push to every subscribed device. The symbol is resolved to canonical form first; if resolution fails, relay the candidates to the user instead of guessing.',
      inputSchema: z.object({
        symbol: z.string().describe('Ticker, e.g. NVDA, US.NVDA, HK.00700'),
        kind: z.enum(['price_above', 'price_below', 'pct_move_day']).describe('price_above: last >= threshold; price_below: last <= threshold; pct_move_day: abs day move % >= threshold'),
        threshold: z.number().positive().describe('Price level, or percent for pct_move_day (3 = 3%)'),
        note: z.string().max(500).optional().describe('Optional note shown in the notification, e.g. the reason for the alert'),
      }),
      execute: async ({ symbol, kind, threshold, note }) => {
        const { resolveSymbol } = await import('../lib/yahoo')
        const resolution = await resolveSymbol(symbol)
        if (resolution.status !== 'resolved') {
          return {
            error: `could not resolve symbol "${symbol}" (${resolution.status})`,
            ...(resolution.status === 'ambiguous' ? { candidates: resolution.candidates } : {}),
          }
        }
        const { checkNewAlert } = await import('../lib/alert-quote')
        const problem = await checkNewAlert(resolution.symbol, { kind, threshold })
        if (problem) return { error: problem }
        const { createAlert } = await import('../lib/alerts')
        const alert = await createAlert({ symbol: resolution.symbol, kind, threshold, note: note ?? null })
        return { alert, message: `Alert armed: ${alert.symbol} ${alert.kind} ${alert.threshold}. The server checks every minute; when it triggers the user is emailed (if a recipient is set in Settings → Notifications) and pushed to subscribed devices.` }
      },
    }),

    'alert_list': tool({
      description:
        'List the user\'s price alerts. Defaults to active (armed) alerts; pass status=triggered for fired ones, cancelled, or all. Use for "what alerts do I have", or to find an id before alert_cancel.',
      inputSchema: z.object({
        status: z.enum(['active', 'triggered', 'cancelled', 'all']).default('active'),
      }),
      execute: async ({ status }) => {
        const { listAlerts } = await import('../lib/alerts')
        const alerts = await listAlerts({ status: status === 'all' ? undefined : status })
        return { alerts }
      },
    }),

    'alert_cancel': tool({
      description:
        'Cancel an active price alert by id ("remove my NVDA alert" — call alert_list first if you only know the symbol). Only active alerts can be cancelled.',
      inputSchema: z.object({
        id: z.string().describe('Alert id from alert_list or alert_create'),
      }),
      execute: async ({ id }) => {
        const { cancelAlert } = await import('../lib/alerts')
        const out = await cancelAlert(id)
        return 'error' in out ? { ...out, id } : out
      },
    }),

    // --- Time-based reminders (the reminders:dispatch task, every minute) --

    'reminder_create': tool({
      description:
        'Schedule a one-off reminder — "remind me to check NVDA earnings on Friday 9am" → reminder_create(due_at "2026-10-23T09:00:00+08:00", message "Check NVDA earnings", symbol NVDA). due_at MUST be ISO 8601 with an explicit UTC offset; read relative or bare times ("tomorrow 9am") in the user\'s timezone (call reminder_list first if you don\'t know it — it returns the timezone). At the due minute the user is emailed (if a recipient is set in Settings → Notifications) and pushed to subscribed devices. Confirm back using dueAtLocal. delivery counts only what the server can actually send (it needs a recipient or a device and its RESEND_* / VAPID_* keys); if it shows no email and no devices, tell the user nothing will arrive and to check Settings → Notifications.',
      inputSchema: z.object({
        due_at: z.string().describe('ISO 8601 with offset, e.g. 2026-10-23T09:00:00+08:00'),
        message: z.string().describe('What to remind the user about, up to 500 characters'),
        symbol: z.string().optional().describe('Optional ticker the reminder is about; links the notification to its research page'),
      }),
      execute: async ({ due_at, message, symbol }) => {
        const { reminderCreateSchema, dueAtProblem } = await import('../lib/reminders-core')
        const parsed = reminderCreateSchema.safeParse({ dueAt: due_at, message, symbol })
        if (!parsed.success) {
          return { error: `invalid reminder: ${parsed.error.issues.map(i => `${i.path.join('.') || 'input'} ${i.message}`).join('; ')}. due_at needs an explicit offset, e.g. 2026-10-23T09:00:00+08:00.` }
        }
        const dueAt = new Date(parsed.data.dueAt)
        const problem = dueAtProblem(dueAt, new Date())
        if (problem) return { error: problem, due_at }

        let canonical: string | null = null
        if (parsed.data.symbol) {
          // A reminder is still useful when the ticker doesn't resolve; keep what the user said.
          const { resolveSymbol } = await import('../lib/yahoo')
          const resolution = await resolveSymbol(parsed.data.symbol).catch(() => null)
          canonical = resolution?.status === 'resolved' ? resolution.symbol : parsed.data.symbol.toUpperCase()
        }

        const [{ createReminder }, { getNotificationSettings }, { countPushSubscriptions }, { formatInZone }, { emailConfigFromEnv }, { pushConfigFromEnv }] = await Promise.all([
          import('../lib/reminders'),
          import('../lib/notification-settings'),
          import('../lib/push/subscriptions'),
          import('../../types/zoned-time'),
          import('../lib/email/resend'),
          import('../lib/push/web-push'),
        ])
        const reminder = await createReminder({ dueAt, message: parsed.data.message, symbol: canonical })
        const settings = await getNotificationSettings()
        // A recipient or a device is no use without the server's Resend / VAPID keys.
        const pushDevices = settings.reminders && pushConfigFromEnv() ? await countPushSubscriptions() : 0
        return {
          reminder,
          dueAtLocal: formatInZone(reminder.dueAt, settings.timezone),
          timezone: settings.timezone,
          delivery: { email: settings.email !== null && settings.reminders && emailConfigFromEnv() !== null, pushDevices, remindersEnabled: settings.reminders },
        }
      },
    }),

    'reminder_list': tool({
      description:
        'List the user\'s reminders with due times in their timezone (dueAtLocal) and the timezone itself. Defaults to scheduled (upcoming); pass sent, cancelled or all. Use for "what reminders do I have", or to find an id before reminder_cancel.',
      inputSchema: z.object({
        status: z.enum(['scheduled', 'sent', 'cancelled', 'all']).default('scheduled'),
      }),
      execute: async ({ status }) => {
        const [{ listReminders }, { getNotificationSettings }, { formatInZone }] = await Promise.all([
          import('../lib/reminders'),
          import('../lib/notification-settings'),
          import('../../types/zoned-time'),
        ])
        const { timezone } = await getNotificationSettings()
        const reminders = await listReminders({ status: status === 'all' ? undefined : status })
        return { timezone, reminders: reminders.map(r => ({ ...r, dueAtLocal: formatInZone(r.dueAt, timezone) })) }
      },
    }),

    'reminder_cancel': tool({
      description:
        'Cancel a scheduled reminder by id (call reminder_list first if you only know what it was about). Reminders that already fired cannot be cancelled.',
      inputSchema: z.object({
        id: z.string().describe('Reminder id from reminder_list or reminder_create'),
      }),
      execute: async ({ id }) => {
        const { cancelReminder } = await import('../lib/reminders')
        const reminder = await cancelReminder(id)
        if (!reminder) return { error: 'reminder not found or not scheduled', id }
        return { reminder }
      },
    }),
  }
}
