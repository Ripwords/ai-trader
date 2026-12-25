import { z, type ZodString, type ZodType } from 'zod'
import { briefContentSchema, briefOptionSchema, WEEKEND_LIMITS, type BriefAnswer, type BriefContent, type BriefOption } from '../../../types/briefs'
import { localCountry } from '../headlines'
import { toYahooSymbol } from '../yahoo'
import { isWeekendBrief } from './calendar'
import { wasClipped, type EvidenceItem } from './evidence'
import type { Dossier } from './gather'
import { candidateFor } from './ideas'
import { parseListing, symbolKey } from './listing'
import { clipGap, namesCompany, plainIntroduction, shorten, tradeAdvice } from './plain'
import { unsupportedFigures, wrongPrice } from './prices'
import { mentionsSymbol } from './subjects'

export interface ValidatedBrief {
  /** Null when the answer does not have the shape of a brief at all. */
  content: BriefAnswer | null
  /** What is wrong, worded for the analyst to fix. Empty means publishable. */
  errors: string[]
  /** Figures in a call that the evidence was not seen to give. Raised with a repair, never the reason for one. */
  unmatched: string[]
}

type Call = BriefContent['calls'][number]
type Development = BriefContent['developments'][number]

/** What the owner may do with a symbol. `unknown` when it was not read whether they hold it, or whether it is locked. */
export type Stake = 'held' | 'locked' | 'not_held' | 'unknown'

/**
 * Only moomoo's own live answer makes something tradable. The tracker can be
 * stale or cover another broker, so a holding only it shows is `unknown`.
 */
export function stakeOf(d: Dossier, symbol: string): Stake {
  const key = symbolKey(symbol)
  if (!d.lockedSymbols) return 'unknown'
  if (d.lockedSymbols.includes(key)) return 'locked'
  if (!d.investments) return 'unknown'
  if (d.investments.positions.some(p => p.symbol === key && p.qty > 0)) return 'held'
  if (d.netWorth?.positions.some(p => symbolKey(p.symbol) === key && p.quantity > 0)) return 'unknown'
  return d.investments.unread_accounts.length === 0 ? 'not_held' : 'unknown'
}

/** The symbol in its one spelling, or null when nothing gathered or looked up names it. */
function knownSymbol(d: Dossier, raw: string): string | null {
  const key = symbolKey(raw)
  const known = d.quotes.has(key) || d.mentions.has(key)
    || d.investments?.positions.some(p => p.symbol === key)
    || d.openCalls.some(c => c.symbol === key)
    || d.netWorth?.positions.some(p => symbolKey(p.symbol) === key)
  return known ? key : null
}

const ADVICE_ERROR = 'contains trade advice. Keep trade advice in calls and options.'
const LINK = /https?:\/\/|\bwww\.|\]\(/i
const LINK_ERROR = 'contains a link. Never write one; cite the source id and the app adds the link.'

function positionError({ symbol, action }: Call, d: Dossier): string | null {
  if (action === 'no_view') return null
  const stake = stakeOf(d, symbol)
  if ((stake === 'held' || stake === 'not_held') && parseListing(symbol).kind !== 'listed') {
    return `${symbol} is not an ordinary listed security, so the only allowed action is no_view.`
  }
  switch (stake) {
    case 'unknown': return `${symbol}: whether the owner holds it and may trade it could not be read, so the only allowed action is no_view.`
    case 'locked': return `${symbol} is locked: the owner cannot trade it. Use no_view or leave it out.`
    case 'held':
      if (action === 'buy') return `${symbol} is already held, so buying more is "add", not "buy".`
      if (action === 'trim' && !d.positions.get(symbol)?.facts.trimShares) {
        return `${symbol}: a third of this holding cannot be sold in whole lots. Choose hold or sell.`
      }
      return null
    case 'not_held':
      if (action !== 'buy') return `${symbol} is not held, so "${action}" makes no sense. Only buy or no_view is possible.`
      const quote = d.quotes.get(symbol)
      if (!quote) return `${symbol}: a buy needs a quote read for this brief, and there is none. Leave it out.`
      if (d.brief.kind !== 'morning') return `${symbol}: a buy is possible only in a morning brief.`
      const facts = d.ideas?.candidates.get(symbol)?.facts
      if (!facts || candidateFor({ ...facts, regularMarketPrice: quote.price, currency: quote.currency }, facts, d.now)?.symbol !== symbol) {
        return `${symbol}: the figures do not pass the hard filters for a new idea. Leave it out.`
      }
      return null
  }
}

const aboutCompany = (s: EvidenceItem, symbol: string, d: Dossier): boolean =>
  s.kind === 'news' ? mentionsSymbol(`${s.title} ${s.excerpt}`, symbol, d.names) : s.symbols.includes(symbol)

const concerns = (s: EvidenceItem, symbol: string, d: Dossier): boolean => s.macro || aboutCompany(s, symbol, d)

function supportError({ symbol, action, sourceIds }: Call, d: Dossier): string | null {
  if (action === 'no_view') return null
  const support = sourceIds.flatMap(id => d.book.get(id) ?? []).filter(s => concerns(s, symbol, d))
  if (action === 'buy' && !support.some(s => s.kind === 'data' && s.id === `data-valuation-${symbol}` && s.symbols.includes(symbol))) {
    return `${symbol}: a buy must cite its own valuation evidence, data-valuation-${symbol}.`
  }
  const position = d.positions.get(symbol)
  const sale = position?.facts.lastSale
  const cutoff = new Date(d.now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10)
  if ((action === 'trim' || action === 'sell') && position && sale && sale.date >= cutoff) {
    const later = support.some((s) => {
      if (s.kind === 'data' || !s.publishedAt || !aboutCompany(s, symbol, d)) return false
      const published = Date.parse(s.publishedAt)
      if (published > d.now.getTime()) return false
      // SEC filing dates carry no time of day.
      if (position.lastSaleAt === null || s.publishedAt.endsWith('T00:00:00.000Z')) return s.publishedAt.slice(0, 10) > sale.date
      return published > position.lastSaleAt
    })
    if (!later) return `${symbol}: the owner already sold shares. To ${action}, cite a filing or news about ${symbol} published after the sale on ${sale.date}. Valuation alone is insufficient.`
  }
  if (sourceIds.length === 0) return `${symbol}: "${action}" cites no source. Cite the evidence behind it, or use no_view.`
  if (support.length === 0) return `${symbol}: "${action}" cites nothing about ${symbol}. Cite a source about it, or use no_view.`
  if ((action === 'buy' || action === 'add') && support.every(s => s.id === `data-position-${symbol}`)) {
    return `${symbol}: "${action}" rests only on the owner's own position. Cite a reason to own more, or use no_view.`
  }
  return null
}

const LEVELS = ['speculative', 'reported', 'confirmed'] as const

/** The strongest label the cited sources carry. The model may claim less, never more. */
function supportedLevel(sources: readonly EvidenceItem[], symbols: readonly string[], d: Dossier): Development['evidence'] {
  const about = (s: EvidenceItem) => s.symbols.some(x => symbols.includes(x))
  const confirms = (s: EvidenceItem) => s.kind === 'data' ? about(s) : s.kind === 'filing' && s.read && (s.macro || symbols.length === 0 || about(s))
  if (sources.some(confirms)) return 'confirmed'
  const reports = (s: EvidenceItem) => s.kind === 'news' && (symbols.length === 0 || symbols.some(x => concerns(s, x, d)))
  return sources.some(reports) ? 'reported' : 'speculative'
}

/** An item of the answer with what is wrong with it. */
interface Checked<T> { value: T; problems: string[] }
/** `unsupported` figures are named to the reader. The match is too rough to pay for a repair or lose the call. */
interface CheckedCall extends Checked<Call> { unsupported: string[] }

function checkDevelopment(dev: Development, d: Dossier, weekend: boolean, lastTry: boolean): Checked<Development> {
  const where = `development "${dev.title}"`
  const problems: string[] = []
  const sourceIds = [...new Set(dev.sourceIds)]
  const sources = sourceIds.flatMap(id => d.book.get(id) ?? [])
  for (const id of sourceIds) if (!d.book.get(id)) problems.push(`${where}: ${id} is not a source id in the evidence.`)
  const symbols = [...new Set(dev.symbols.map((raw) => {
    const known = knownSymbol(d, raw)
    if (!known) problems.push(`${where}: ${raw} is not a symbol in the evidence. Use a listed symbol, or name the company in the text instead.`)
    return known ?? raw
  }))]
  const texts = [dev.title, dev.meaning, dev.counterpoint]
  for (const symbol of symbols) {
    const claim = texts.map(t => wrongPrice(t, symbol, d)).find(Boolean)
    if (claim) problems.push(`${where}: ${claim}`)
  }
  if (texts.some(t => LINK.test(t))) problems.push(`${where} ${LINK_ERROR}`)
  if (texts.some(t => tradeAdvice(t, namesCompany(d)))) problems.push(`${where} ${ADVICE_ERROR}`)
  const { area, ...story } = dev
  let assigned = area
  if (weekend) {
    const areas = new Set(sources.flatMap(s => s.area ?? []))
    const fromSource = areas.size === 1 ? [...areas][0] : undefined
    const unsupported = area === 'local' && !localCountry(d.brief.timezone)
    if (!area || unsupported || (fromSource && area !== fromSource)) {
      const namesHolding = d.investments?.positions.some(p => p.qty > 0
        && (symbols.includes(p.symbol) || texts.some(t => mentionsSymbol(t, p.symbol, d.names))))
      assigned = fromSource ?? (namesHolding ? 'holdings' : undefined)
      if (!lastTry || !assigned) problems.push(`${where}: set area to ${assigned ?? 'local, global or holdings'}.`)
    }
  }
  else {
    if (area && !lastTry) problems.push(`${where}: set area to null outside weekend morning briefs.`)
    assigned = undefined
  }
  const claimed = LEVELS.indexOf(dev.evidence)
  return {
    problems,
    value: {
      ...story, ...(assigned ? { area: assigned } : {}), sourceIds, symbols,
      evidence: LEVELS[Math.min(claimed, LEVELS.indexOf(supportedLevel(sources, symbols, d)))]!,
      isNew: dev.isNew && !(sources.length > 0 && sources.every(s => s.reported)),
    },
  }
}

/** Figures in the reason that nothing the analyst had about this symbol gives. */
function unsupportedIn({ reason, symbol, action, sourceIds }: Call, d: Dossier): string[] {
  if (action === 'no_view') return []
  // A reason may compare the company with another one it names.
  const named = [...d.quotes.keys()].filter(s => s !== symbol && mentionsSymbol(reason, s, d.names))
  const items = d.book.items().filter(i => sourceIds.includes(i.id) || (i.kind === 'data' && i.symbols.length === 0)
    || concerns(i, symbol, d) || named.some(s => aboutCompany(i, s, d)))
  if (items.some(wasClipped)) return []
  const quote = d.quotes.get(symbol)
  return unsupportedFigures(reason, [
    ...items.map(i => `${i.title}. ${i.excerpt}`),
    ...d.memories,
    ...d.gaps,
    ...d.openCalls.filter(c => c.symbol === symbol).map(c => `${c.reason} ${c.confidence}%`),
    ...d.previous.slice(0, 1).flatMap(b => b.content ? [b.content.headline, b.content.summary, ...b.content.developments.map(x => x.title)] : []),
    ...d.movers.filter(m => m.symbol === symbol).map(m => `${m.changePct} ${m.contributionPct ?? ''}`),
    ...(quote?.changePct ? [String(quote.changePct)] : []),
    ...(d.scorecard ? [d.scorecard] : []),
    ...(d.brief.trigger ? [d.brief.trigger.reason] : []),
  ])
}

function checkCall(raw: Call, d: Dossier): CheckedCall {
  const known = knownSymbol(d, raw.symbol)
  const call = { ...raw, symbol: known ?? raw.symbol, sourceIds: [...new Set(raw.sourceIds)] }
  const problems = call.sourceIds.filter(id => !d.book.get(id)).map(id => `call on ${raw.symbol}: ${id} is not a source id in the evidence.`)
  if (call.action !== 'hold' && call.action !== 'no_view' && call.confidence <= 50) {
    problems.push(`${call.symbol}: not strong enough: use hold or no view`)
  }
  if (!known) {
    problems.push(`call: ${raw.symbol} is not a symbol in the evidence. Look it up first, or name the company in the text instead.`)
    return { value: call, problems, unsupported: [] }
  }
  const misfit = positionError(call, d) ?? (problems.length ? null : supportError(call, d))
  if (misfit) problems.push(misfit)
  const texts = [call.reason, call.invalidation]
  const claim = texts.map(t => wrongPrice(t, known, d)).find(Boolean)
  if (claim) problems.push(`call on ${known}: ${claim}`)
  if (texts.some(t => LINK.test(t))) problems.push(`call on ${known} ${LINK_ERROR}`)
  return { value: call, problems, unsupported: unsupportedIn(call, d) }
}

function checkOption(raw: BriefOption, d: Dossier): Checked<BriefOption> {
  const symbol = raw.symbol === null ? null : knownSymbol(d, raw.symbol)
  const sourceIds = [...new Set(raw.sourceIds)]
  const problems = sourceIds.filter(id => !d.book.get(id)).map(id => `option: ${id} is not a source id in the evidence.`)
  if (raw.symbol !== null && (!symbol || parseListing(symbol).kind !== 'listed')) {
    problems.push(`option: ${raw.symbol} is not a listing in the evidence.`)
  }
  const problem = proseProblem(raw.text, d, true)
  if (problem) problems.push(`option ${problem}`)
  return { value: { ...raw, symbol, sourceIds }, problems }
}

function proseProblem(text: string, d: Dossier, allowAdvice = false): string | null {
  if (LINK.test(text)) return LINK_ERROR
  if (!allowAdvice && tradeAdvice(text, namesCompany(d))) return ADVICE_ERROR
  for (const symbol of d.quotes.keys()) {
    const claim = wrongPrice(text, symbol, d)
    if (claim) return `: ${claim}`
  }
  return null
}

const MAX_DEVELOPMENTS = 4
const MAX_WATCH = 3
const MAX_CALLS = 60

function briefFields(lastTry: boolean) {
  const shape = briefContentSchema.shape
  const prose = (field: ZodString, words = Infinity) =>
    z.string().trim().transform((text, ctx) => {
      const chars = field.maxLength!
      if (lastTry) {
        const short = shorten(text, chars)
        return short === '…' ? '' : short
      }
      if (text.length > chars || (words < Infinity && text.split(/\s+/).length > words * 1.25)) {
        const limits = [`${chars} characters`]
        if (words < Infinity) limits.push(`${words} words`)
        ctx.addIssue({ code: 'custom', message: `Shorten to at most ${limits.join(', ')}.` })
      }
      return text
    }).pipe(field)
  const dev = shape.developments.element
  const area = dev.shape.area.nullish().transform(a => a ?? undefined)
  const call = shape.calls.element
  return {
    headline: prose(shape.headline, 11),
    summary: prose(shape.summary, 40),
    developments: dev.extend({
      area: lastTry ? area.catch(undefined) : area,
      title: prose(dev.shape.title, 11),
      meaning: prose(dev.shape.meaning, 29),
      counterpoint: prose(dev.shape.counterpoint, 19),
    }).array(),
    calls: call.extend({
      reason: prose(call.shape.reason, 24),
      invalidation: prose(call.shape.invalidation, 14),
    }).array().max(MAX_CALLS),
    options: briefOptionSchema.array().min(2).max(3).refine(items => items.at(-1)?.symbol === null, 'The last option must have symbol null.'),
    watch: prose(shape.watch.element).array().max(MAX_WATCH),
    gaps: prose(shape.gaps.element).array(),
  }
}

const firstAnswer = z.object(briefFields(false))
const shape = briefFields(true)

interface Salvaged {
  options: BriefOption[]
  developments: Development[]
  calls: Call[]
  watch: string[]
  gaps: string[]
  headline: string | null
  summary: string | null
  /** Items that did not have their shape. */
  unreadable: number
}

/** Reads an answer item by item, so one bad call does not cost the others. Null when it is not a brief at all. */
function salvage(input: unknown): Salvaged | null {
  if (input === null || typeof input !== 'object') return null
  const given = input as Record<string, unknown>
  if (!Array.isArray(given.developments) && !Array.isArray(given.calls)) return null
  let unreadable = 0
  const each = <T>(raw: unknown, schema: ZodType<T, z.ZodTypeDef, unknown>): T[] => {
    if (!Array.isArray(raw)) {
      unreadable += 1
      return []
    }
    return raw.flatMap((item) => {
      const parsed = schema.safeParse(item)
      if (!parsed.success) unreadable += 1
      return parsed.success ? [parsed.data] : []
    })
  }
  return {
    developments: each(given.developments, shape.developments.element),
    calls: each(given.calls, shape.calls.element),
    options: Array.isArray(given.options) ? given.options.flatMap(item => briefOptionSchema.safeParse(item).data ?? []) : [],
    watch: each(given.watch, shape.watch.element),
    gaps: each(given.gaps, shape.gaps.element),
    headline: shape.headline.safeParse(given.headline).data ?? null,
    summary: shape.summary.safeParse(given.summary).data ?? null,
    unreadable,
  }
}

const count = (n: number, what: string): string[] => n > 0 ? [`${n} ${what}${n === 1 ? '' : 's'}`] : []

/** Small things with one right fix are fixed in each `value`; the rest is listed as its `problems`. */
function check(d: Dossier, answer: Pick<BriefAnswer, 'developments' | 'calls' | 'options'>, lastTry: boolean) {
  const weekend = isWeekendBrief(d.brief)
  const limit = weekend ? WEEKEND_LIMITS.total : MAX_DEVELOPMENTS
  const counts = { local: 0, global: 0, holdings: 0 }
  let kept = 0
  const developments = answer.developments.map(x => {
    const checked = checkDevelopment(x, d, weekend, lastTry)
    if (lastTry && checked.problems.length) return checked
    const { area } = checked.value
    if (area && ++counts[area] > WEEKEND_LIMITS[area]) {
      checked.problems.push(`Give at most ${WEEKEND_LIMITS[area]} developments in area ${area}.`)
      if (lastTry) return checked
    }
    if (++kept > limit) checked.problems.push(`Give at most ${limit} developments.`)
    return checked
  })
  const calls = answer.calls.map(x => checkCall(x, d))
  const options = answer.options.map(x => checkOption(x, d))
  const buys = calls.filter(c => c.value.action === 'buy')
  if (buys.length > 1) for (const c of buys) c.problems.push('Give at most one buy, and only in a morning brief.')
  const uses = new Map<string, number>()
  for (const { value } of calls) uses.set(value.symbol, (uses.get(value.symbol) ?? 0) + 1)
  for (const c of calls) if (uses.get(c.value.symbol)! > 1) c.problems.push(`${c.value.symbol} has more than one call. Give one.`)

  const held = (d.investments?.positions ?? []).filter(p => p.qty > 0).sort((a, b) => (b.weight_pct ?? 0) - (a.weight_pct ?? 0)).map(p => p.symbol)
  const missing = d.brief.kind === 'morning' ? held.filter(s => !uses.has(s)).slice(0, Math.max(0, MAX_CALLS - uses.size)) : []
  return { developments, calls, options, held, missing, gathered: d.gaps.map(clipGap) }
}

/** Checks an answer against what was gathered. Anything that needs judgement is returned as an error. */
export function validateBrief(input: unknown, d: Dossier): ValidatedBrief {
  const parsed = firstAnswer.safeParse(input)
  // There is only one repair. Report unsafe calls even if another field ran long.
  const answer = parsed.success ? parsed.data : salvage(input)
  const issues = parsed.success ? [] : parsed.error.issues.map(i => `${i.path.join('.') || 'answer'}: ${i.message}`)
  if (!answer) return { content: null, errors: issues, unmatched: [] }
  const { developments, calls, options, missing, gathered } = check(d, answer, false)
  const errors = [...issues, ...new Set([...developments, ...calls, ...options].flatMap(x => x.problems))]
  const unmatched = calls.filter(c => c.unsupported.length > 0).map(({ value, unsupported }) =>
    `call on ${value.symbol}: the evidence about it does not give ${unsupported.join(', ')}. Copy the figure from the evidence, cite the source that states it, or leave it out.`)
  for (const part of ['headline', 'summary'] as const) {
    const problem = proseProblem(answer[part] ?? '', d)
    if (problem) errors.push(`The ${part} ${problem}`)
  }
  if ([...answer.watch, ...answer.gaps].some(t => LINK.test(t))) errors.push(`A watch item or gap ${LINK_ERROR}`)
  if ([...answer.watch, ...answer.gaps].some(t => tradeAdvice(t, namesCompany(d)))) errors.push(`A watch item or gap ${ADVICE_ERROR}`)
  if (missing.length > 0) errors.push(`The morning brief needs a call or no_view on every holding. Missing: ${missing.join(', ')}.`)
  if (!parsed.success) return { content: null, errors, unmatched }
  return {
    errors,
    unmatched,
    content: {
      ...parsed.data, developments: developments.map(x => x.value), calls: calls.map(x => x.value),
      options: options.map(x => x.value), gaps: [...new Set([...gathered, ...answer.gaps])],
    },
  }
}

/**
 * For when nobody will try again: keeps every item that is sound and says what
 * was left out. Once anything is rejected the app writes the headline and
 * summary, because the model's own may still rest on it. Null when no sound
 * item is left to introduce.
 */
export function salvageBrief(input: unknown, d: Dossier): BriefAnswer | null {
  const answer = salvage(input)
  if (!answer) return null
  const { developments, calls, options, held, missing, gathered } = check(d, answer, true)
  const sound = <T>(items: Array<Checked<T>>): T[] => items.filter(x => x.problems.length === 0).map(x => x.value)
  const kept = {
    developments: sound(developments),
    calls: sound(calls).slice(0, MAX_CALLS),
    options: sound(options).slice(0, 3),
  }
  const watch = answer.watch.filter(t => !LINK.test(t) && !tradeAdvice(t, namesCompany(d))).slice(0, MAX_WATCH)
  const gaps = answer.gaps.filter(t => !LINK.test(t) && !tradeAdvice(t, namesCompany(d)))

  const { headline, summary } = answer
  const introIsSound = headline !== null && summary !== null && !proseProblem(headline, d) && !proseProblem(summary, d)
  const rejected = [
    ...count(developments.length - kept.developments.length, 'development'),
    ...count(calls.length - kept.calls.length, 'call'),
    ...count(answer.watch.length - watch.length, 'watch item'),
    ...count(answer.gaps.length - gaps.length, 'gap'),
    ...count(answer.unreadable, 'unreadable item'),
    ...(introIsSound ? [] : ['the headline and summary']),
  ]
  const failed = new Set(calls.filter(x => x.problems.length > 0).map(x => x.value.symbol))
  const refused = held.filter(s => failed.has(s))
  const onlyCallsDropped = rejected.length === 1 && calls.length > kept.calls.length
  if (rejected.length > 0 && kept.developments.length + kept.calls.length + refused.length === 0
    && !(onlyCallsDropped && kept.options.length)) return null

  return {
    ...(rejected.length === 0 && headline !== null && summary !== null ? { headline, summary } : plainIntroduction(d, kept.developments)),
    developments: kept.developments,
    options: kept.options,
    calls: [
      ...kept.calls,
      ...refused.map(s => noView(s, 'The call suggested here failed a check against the evidence.')),
      ...missing.map(s => noView(s, 'The analyst gave no view on this holding.')),
    ].slice(0, MAX_CALLS),
    watch,
    gaps: [...new Set([
      ...gathered,
      ...gaps,
      ...calls.filter(c => c.problems.length === 0 && c.unsupported.length > 0).map(({ value, unsupported }) => clipGap(
        `${unsupported.length === 1 ? 'A figure' : 'Figures'} in the reason for ${toYahooSymbol(value.symbol)} ${unsupported.length === 1 ? 'was' : 'were'} not found in this brief's evidence: ${unsupported.join(', ')}.`)),
      ...(rejected.length ? [clipGap(`Checks failed. Items left out: ${rejected.join(', ')}.`)] : []),
    ])],
  }
}

export function noView(symbol: string, reason: string): Call {
  return { symbol, action: 'no_view', confidence: 0, reason, sourceIds: [], invalidation: 'Nothing to prove wrong: no view was given.' }
}
