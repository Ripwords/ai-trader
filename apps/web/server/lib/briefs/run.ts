import type { BriefContent, BriefDraft, CallAction, DraftCall, Market } from '../../../types/briefs'
import { analyse, type AnalyseDeps } from './analyse'
import { toBriefSource, type EvidenceStore } from './evidence'
import { figuresOf, gather, liveSources, type BriefHistory, type BriefRequest, type Dossier, type GatherDeps } from './gather'
import { DATA_ONLY_GAP, firstSentence } from './present'
import type { ClaimedBrief, RunBriefDeps } from './store'
import { eventFilings } from '../sec-edgar'
import { untilAborted, within } from '../within'
import { clipGap, plainHeadlines, plainIntroduction, planStep, shorten } from './plain'
import { noView, salvageBrief } from './validate'
import { whyNoAnalysis } from './why-no-analysis'

export type ProduceDeps = GatherDeps & AnalyseDeps

export interface ProducedBrief extends Omit<BriefDraft, 'calls'> {
  droppedIdea?: string
  triggerSourceIds: string[]
  intro: ReturnType<typeof plainIntroduction>
  names: Record<string, string>
  /** What the app knows about each called symbol. The model never supplies these. */
  positions: Array<{ symbol: string; price: number | null; currency: string | null; heldQty: number }>
  /** Why the brief holds data only, for the log. Null when the analyst wrote it. */
  analysisError: string | null
}

/** A brief with no analysis in it: what the data says, and that nobody has judged it. */
function plainBrief(d: Dossier, why: string): { content: BriefContent; cited: string[] } {
  const inv = d.investments
  const move = inv?.total_day_change_pct ?? null
  const unread = d.book.items().filter(i => i.kind === 'filing' && !i.reported).slice(0, 4)
  const developments = plainHeadlines(d)
  const intro = plainIntroduction(d, developments)
  const headline = move === null && !developments.length ? 'Data only: the analysis was not available' : intro.headline
  const summary = developments.length ? shorten(why, 320) : shorten(`${why} ${firstSentence(intro.summary)}`, 320)
  const holdings = d.brief.kind === 'morning' ? (inv?.positions ?? []).filter(p => p.qty > 0).slice(0, 60) : []
  return {
    content: {
      headline,
      summary,
      developments,
      calls: holdings.map(p => noView(p.symbol, 'The analysis was not available for this brief.')),
      watch: d.upcoming.slice(0, 3).map(u => `${u.symbol} reports earnings on ${u.date}.`),
      gaps: [...d.gaps.map(clipGap), DATA_ONLY_GAP],
    },
    cited: [...developments.flatMap(x => x.sourceIds), ...unread.map(i => i.id), ...d.upcoming.slice(0, 3).map(u => `data-earnings-${u.symbol}`)],
  }
}

/** Gathers, analyses and validates. Falls back to data only; throws only when aborted. */
export async function produceBrief(request: BriefRequest, deps: ProduceDeps): Promise<ProducedBrief> {
  const d = await gather(request, deps)
  let content: BriefDraft['content']
  let cited: string[]
  let droppedIdea: string | undefined
  let analysisError: string | null = null
  try {
    const signal = AbortSignal.any([...(deps.signal ? [deps.signal] : []), AbortSignal.timeout(Math.max(0, Math.min(RUN_MS, (deps.deadline ?? Infinity) - Date.now())))])
    let answer = await untilAborted(analyse(d, { ...deps, signal }), signal)
    const buy = answer.calls.find(c => c.action === 'buy')
    if (buy && d.ideas) {
      const { symbol } = buy
      const refreshed = await untilAborted(within(d.ideas.lookup(symbol), QUOTE_MS, null), signal)
      if (refreshed?.symbol === symbol) {
        d.ideas.candidates.set(symbol, refreshed)
        const { regularMarketPrice: price, currency } = refreshed.facts
        d.quotes.set(symbol, { price, currency, previousClose: null, changePct: null })
      } else d.quotes.delete(symbol)
      // Run the same hard filters and price checks against the new evidence.
      const checked = salvageBrief(answer, d)
      if (!checked) throw new Error('The new idea failed its final quote check.')
      if (!checked.calls.some(c => c.action === 'buy')) droppedIdea = symbol
      answer = checked
    }
    content = answer
    cited = [...answer.developments, ...answer.calls, ...answer.options].flatMap(x => x.sourceIds)
  }
  catch (err) {
    deps.signal?.throwIfAborted()
    analysisError = err instanceof Error ? err.message : String(err)
    ;({ content, cited } = plainBrief(d, whyNoAnalysis(err, request.timezone)))
  }
  const fallback = planStep(d)
  cited.push(...d.triggerSourceIds)
  if (fallback) cited.push(...fallback.sourceIds)
  return {
    planStep: fallback, triggerSourceIds: d.triggerSourceIds, droppedIdea,
    content: { ...content, figures: figuresOf(d), ideas: d.ideas?.summary(content.calls) },
    intro: plainIntroduction(d, []),
    names: Object.fromEntries([...content.calls.map(c => c.symbol), ...(droppedIdea ? [droppedIdea] : [])].map(s => [s, d.names.get(s) ?? ''])),
    sources: [...new Set(cited)].flatMap(id => d.book.get(id) ?? []).map(toBriefSource),
    positions: content.calls.map(({ symbol }) => {
      const quote = d.quotes.get(symbol)
      return {
        symbol,
        price: quote?.price ?? null,
        currency: quote?.currency ?? null,
        heldQty: d.investments?.positions.find(p => p.symbol === symbol)?.qty ?? 0,
      }
    }),
    analysisError,
  }
}

/** What the app around the analyst provides. `livePorts` joins them to the core unit. */
export interface RunPorts extends Omit<ProduceDeps, 'now' | 'signal'> {
  /** A delayed quote by Yahoo symbol: an index to see whether a market traded, a benchmark to grade against. */
  quote(symbol: string): Promise<{ price: number; at: Date | null } | null>
  tradingDay(market: Market, date: string, indexTime: Date | null): 'yes' | 'no' | 'unknown'
  benchmarkFor(symbol: string): string | null
}

const INDEX: Record<Market, string> = { US: '^GSPC', HK: '^HSI', SG: '^STI', MY: '^KLSE', CN: '000300.SS', JP: '^N225' }

function triggerOf(raw: ClaimedBrief['trigger']): BriefRequest['trigger'] {
  if (!raw) return null
  return {
    ...(raw.type === 'filing' && { filings: eventFilings(raw.cik, raw.filings) }),
    symbol: typeof raw.symbol === 'string' ? raw.symbol : null,
    reason: typeof raw.reason === 'string' ? raw.reason : 'A check between briefs found a material move.',
  }
}

/** The task stops a brief after 15 minutes. One of them is kept for publishing. */
const RUN_MS = 14 * 60_000
const QUOTE_MS = 10_000

async function callsToRecord(made: ProducedBrief, ports: RunPorts): Promise<DraftCall[]> {
  const judged = made.content.calls.filter(c => c.action !== 'no_view')
  const benchmarks = new Map<string, number | null>()
  await Promise.all([...new Set(judged.map(c => ports.benchmarkFor(c.symbol)))].map(async (symbol) => {
    if (symbol) benchmarks.set(symbol, (await within(ports.quote(symbol), QUOTE_MS, null))?.price ?? null)
  }))
  return judged.map(({ symbol, action, confidence, reason, invalidation }) => {
    const known = made.positions.find(p => p.symbol === symbol)
    const benchmarkSymbol = ports.benchmarkFor(symbol)
    return {
      symbol, action, confidence, reason, invalidation,
      priceAtCall: known?.price ?? null,
      currency: known?.currency ?? null,
      benchmarkSymbol,
      benchmarkAtCall: benchmarkSymbol ? benchmarks.get(benchmarkSymbol) ?? null : null,
      // Only "sell" states its own size: all of it. The others are sized when an order is queued.
      qty: action === 'sell' && known?.heldQty ? known.heldQty : null,
    }
  })
}

/** Writes the private draft unless the exchange was closed. */
export async function runBrief(brief: ClaimedBrief, deps: RunBriefDeps, given?: RunPorts): Promise<void> {
  const { signal } = deps
  signal.throwIfAborted()
  const deadline = Date.now() + RUN_MS
  const ports = given ?? await livePorts()
  const knownGaps: string[] = []
  if (brief.market && brief.kind !== 'event') {
    const index = await within(ports.quote(INDEX[brief.market]), QUOTE_MS, null)
    signal.throwIfAborted()
    const traded = ports.tradingDay(brief.market, brief.localDate, index?.at ?? null)
    if (traded === 'no') {
      await deps.skip(`The ${brief.market} market was closed on ${brief.localDate}.`)
      return
    }
    if (traded === 'unknown') knownGaps.push(`The index could not be read, so it is not certain whether the ${brief.market} market was open.`)
  }

  const made = await produceBrief({
    kind: brief.kind, market: brief.market, localDate: brief.localDate, timezone: deps.timezone, trigger: triggerOf(brief.trigger), knownGaps,
  }, { ...ports, now: new Date(), signal, deadline: deadline - QUOTE_MS })
  if (made.analysisError) console.error(`[briefs] ${brief.slotKey} has data only:`, made.analysisError)

  const calls = await callsToRecord(made, ports)
  signal.throwIfAborted()
  const { positions: _positions, analysisError: _analysisError, ...draft } = made
  const staged = await deps.finish({ ...draft, calls })
  if (!staged) console.warn(`[briefs] ${brief.slotKey} lost its lease before checking`)
}

interface Tally { total: number; right: number; wrong: number; flat: number; ratePct: number | null }

/**
 * The scorecard as the analyst reads it. The totals cover calls that took a
 * side; a hold is right much of the time by doing nothing, so it is apart.
 * Null only when no call has reached its verdict date.
 */
export function scorecardText(card: Tally & { byAction: Partial<Record<CallAction, Tally>>; ungraded?: number }): string | null {
  const line = (label: string, t: Tally) => `${label}: ${t.right} right, ${t.wrong} wrong, ${t.flat} flat${t.ratePct === null ? '' : ` (${t.ratePct.toFixed(0)}% right)`}`
  const { hold, ...sides } = card.byAction
  const lines = [
    ...(card.total > 0 ? [line(`${card.total} finished directional calls (buy, add, trim, sell)`, card)] : []),
    ...(card.total > 0 && card.ratePct === null ? ['Too few to judge a hit rate'] : []),
    ...Object.entries(sides).filter(([, t]) => t.total > 0).map(([action, t]) => line(action, t)),
    ...(hold && hold.total > 0 ? [line(`${hold.total} finished hold calls, counted apart`, hold)] : []),
    ...(card.ungraded ? [`${card.ungraded} call${card.ungraded === 1 ? '' : 's'} overdue for a verdict and not graded`] : []),
  ]
  return lines.length ? `${lines.join('.\n')}.` : null
}

const RECENT_BRIEFS_READ = 20

async function livePorts(): Promise<RunPorts> {
  const [store, { isTradingDay }, { benchmarkForSymbol, getScorecard }, { resolveAgent }, { makeTools }, { getApiClient }, { getYahooQuote }] = await Promise.all([
    import('./store'), import('./calendar'), import('./scorecard'), import('../../llm/model'), import('../../llm/tools'), import('../../llm/http'), import('../yahoo'),
  ])
  const history: BriefHistory = {
    previousBriefs: async limit => (await store.listBriefs(RECENT_BRIEFS_READ)).filter(b => b.status === 'complete').slice(0, limit),
    openCalls: async () => (await store.openCalls()).map(c => ({ ...c, createdAt: c.createdAt.toISOString() })),
    scorecard: async () => scorecardText(await getScorecard()),
  }
  return {
    sources: liveSources(),
    evidence: await liveEvidenceStore(),
    history,
    resolve: () => resolveAgent('brief'),
    tools: () => makeTools(getApiClient()),
    quote: async (symbol) => {
      const q = await getYahooQuote(symbol)
      return q && { price: q.lastPrice, at: q.updateTime ? new Date(q.updateTime) : null }
    },
    tradingDay: isTradingDay,
    benchmarkFor: benchmarkForSymbol,
  }
}

export async function liveEvidenceStore(): Promise<EvidenceStore> {
  const [{ getDb }, { evidence }] = await Promise.all([import('../../../db/client'), import('../../../db/schema')])
  return {
    async touch(items, seenAt) {
      const rows = await getDb().insert(evidence)
        .values(items.map(i => ({ ...i, firstSeenAt: seenAt, lastSeenAt: seenAt })))
        .onConflictDoUpdate({ target: evidence.fingerprint, set: { lastSeenAt: seenAt } })
        .returning({ fingerprint: evidence.fingerprint, firstSeenAt: evidence.firstSeenAt })
      return new Map(rows.map(r => [r.fingerprint, r.firstSeenAt]))
    },
  }
}
