import type { ZodIssue } from 'zod'
import { briefContentSchema, type BriefContent } from '../../../types/briefs'
import { likeness, type EvidenceItem } from './evidence'
import type { Dossier } from './gather'
import { symbolKey } from './listing'
import { wrongPrice } from './prices'
import { mentionsSymbol } from './subjects'

export interface ValidatedBrief {
  /** Null when the answer does not have the shape of a brief at all. */
  content: BriefContent | null
  /** What is wrong, worded for the analyst to fix. Empty means publishable. */
  errors: string[]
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

/** Cut at the end of a sentence when there is one late enough, else at a word. */
function clip(text: string, max: number): string {
  const head = text.slice(0, max)
  const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '))
  if (sentence > max * 0.6) return head.slice(0, sentence + 1)
  return `${head.slice(0, max - 1).replace(/\s+\S*$/, '')}…`
}

/**
 * Models cannot count characters, and a long paragraph is not worth a second
 * call, so whatever is over a limit of the schema is cut to it.
 */
function cutToLimits(input: unknown, issues: readonly ZodIssue[]): unknown {
  const out: unknown = structuredClone(input)
  for (const issue of issues) {
    if (issue.code !== 'too_big' || (issue.type !== 'string' && issue.type !== 'array')) continue
    const max = Number(issue.maximum)
    const last = issue.path.at(-1)
    const parent = issue.path.slice(0, -1).reduce<unknown>((node, key) => (node as Record<string | number, unknown>)[key], out) as Record<string | number, unknown>
    const value = last === undefined ? undefined : parent[last]
    if (typeof value === 'string') parent[last!] = clip(value, max)
    else if (Array.isArray(value)) parent[last!] = value.slice(0, max)
  }
  return out
}

const LINK = /https?:\/\/|\bwww\.|\]\(/i
const LINK_ERROR = 'contains a link. Never write one; cite the source id and the app adds the link.'

function positionError({ symbol, action }: Call, d: Dossier): string | null {
  if (action === 'no_view') return null
  switch (stakeOf(d, symbol)) {
    case 'unknown': return `${symbol}: whether the owner holds it and may trade it could not be read, so the only allowed action is no_view.`
    case 'locked': return `${symbol} is locked: the owner cannot trade it. Use no_view or leave it out.`
    case 'held': return action === 'buy' ? `${symbol} is already held, so buying more is "add", not "buy".` : null
    case 'not_held':
      if (action !== 'buy') return `${symbol} is not held, so "${action}" makes no sense. Only buy or no_view is possible.`
      return d.quotes.has(symbol) ? null : `${symbol}: a buy needs a quote read for this brief, and there is none. Leave it out.`
  }
}

/** A call must rest on something about that company, or on news that reaches every company. Totals and the plan are context. */
function supportError({ symbol, action, sourceIds }: Call, d: Dossier): string | null {
  if (action === 'no_view') return null
  if (sourceIds.length === 0) return `${symbol}: "${action}" cites no source. Cite the evidence behind it, or use no_view.`
  const support = sourceIds.flatMap(id => d.book.get(id) ?? []).filter(s =>
    s.macro || s.symbols.includes(symbol) || (s.kind === 'news' && mentionsSymbol(`${s.title} ${s.excerpt}`, symbol, d.names)))
  if (support.length === 0) return `${symbol}: "${action}" cites nothing about ${symbol}. Cite a source about it, or use no_view.`
  if ((action === 'buy' || action === 'add') && support.every(s => s.id === `data-position-${symbol}`)) {
    return `${symbol}: "${action}" rests only on the owner's own position. Cite a reason to own more, or use no_view.`
  }
  return null
}

const LEVELS = ['speculative', 'reported', 'confirmed'] as const

/** The strongest label the cited sources carry. The model may claim less, never more. */
function supportedLevel(sources: readonly EvidenceItem[], symbols: readonly string[]): Development['evidence'] {
  const about = (s: EvidenceItem) => s.symbols.some(x => symbols.includes(x))
  const confirms = (s: EvidenceItem) => s.kind === 'data' ? about(s) : s.kind === 'filing' && s.read && (s.macro || symbols.length === 0 || about(s))
  if (sources.some(confirms)) return 'confirmed'
  return sources.some(s => s.kind === 'news') ? 'reported' : 'speculative'
}

/** An item of the answer with what is wrong with it. */
interface Checked<T> { value: T; problems: string[] }

function checkDevelopment(dev: Development, d: Dossier): Checked<Development> {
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
    const claim = texts.map(t => wrongPrice(t, symbol, d, { impliedSubject: symbols.length === 1 })).find(Boolean)
    if (claim) problems.push(`${where}: ${claim}`)
  }
  if (texts.some(t => LINK.test(t))) problems.push(`${where} ${LINK_ERROR}`)
  const claimed = LEVELS.indexOf(dev.evidence)
  return {
    problems,
    value: {
      ...dev, sourceIds, symbols,
      evidence: LEVELS[Math.min(claimed, LEVELS.indexOf(supportedLevel(sources, symbols)))]!,
      isNew: dev.isNew && !(sources.length > 0 && sources.every(s => s.reported)),
    },
  }
}

function checkCall(raw: Call, d: Dossier): Checked<Call> {
  const known = knownSymbol(d, raw.symbol)
  const call = { ...raw, symbol: known ?? raw.symbol, sourceIds: [...new Set(raw.sourceIds)] }
  const problems = call.sourceIds.filter(id => !d.book.get(id)).map(id => `call on ${raw.symbol}: ${id} is not a source id in the evidence.`)
  if (!known) {
    problems.push(`call: ${raw.symbol} is not a symbol in the evidence. Look it up first, or name the company in the text instead.`)
    return { value: call, problems }
  }
  const misfit = positionError(call, d) ?? (problems.length ? null : supportError(call, d))
  if (misfit) problems.push(misfit)
  const texts = [call.reason, call.invalidation]
  const claim = texts.map(t => wrongPrice(t, known, d, { impliedSubject: true })).find(Boolean)
  if (claim) problems.push(`call on ${known}: ${claim}`)
  if (texts.some(t => LINK.test(t))) problems.push(`call on ${known} ${LINK_ERROR}`)
  return { value: call, problems }
}

const sentences = (text: string): string[] => text.split(/(?<=[.!?])\s+(?=[^a-z\s])/)

/** What is wrong with a sentence of the headline or summary. These name no symbol of their own, so only an explicit ticker counts. */
function sentenceProblem(text: string, d: Dossier): string | null {
  if (LINK.test(text)) return LINK_ERROR
  for (const symbol of d.quotes.keys()) {
    const claim = wrongPrice(text, symbol, d, { impliedSubject: false })
    if (claim) return `: ${claim}`
  }
  return null
}

/** Removes the items of a list that do not have their shape, so one bad call does not cost the others. */
function withoutMisshapen(input: unknown, issues: readonly ZodIssue[]): unknown {
  const out = structuredClone(input) as Record<string, unknown>
  const bad = new Map<string, Set<number>>()
  for (const { path: [field, index] } of issues) {
    if (typeof field === 'string' && typeof index === 'number') bad.set(field, (bad.get(field) ?? new Set()).add(index))
  }
  for (const [field, at] of bad) out[field] = (out[field] as unknown[]).filter((_, i) => !at.has(i))
  return out
}

const count = (n: number, what: string): string[] => n > 0 ? [`${n} ${what}${n === 1 ? '' : 's'}`] : []

/**
 * Checks an answer against what was gathered. Small things with one right fix
 * are fixed here; anything that needs judgement is returned as an error.
 *
 * `last` is for when nobody will try again: what is wrong is taken out, the
 * brief says so, and the rest stands. Content is null when too little is left.
 */
export function validateBrief(input: unknown, d: Dossier, opts: { last?: boolean } = {}): ValidatedBrief {
  let parsed = briefContentSchema.safeParse(input)
  let misshapen = 0
  if (!parsed.success) parsed = briefContentSchema.safeParse(input = cutToLimits(input, parsed.error.issues))
  if (!parsed.success && opts.last) {
    const items = new Set(parsed.error.issues.flatMap(({ path }) => typeof path[1] === 'number' ? [`${path[0]}.${path[1]}`] : []))
    misshapen = items.size
    if (misshapen) parsed = briefContentSchema.safeParse(withoutMisshapen(input, parsed.error.issues))
  }
  if (!parsed.success) return { content: null, errors: parsed.error.issues.map(i => `${i.path.join('.') || 'answer'}: ${i.message}`) }

  const answer = parsed.data
  const developments = answer.developments.map(x => checkDevelopment(x, d))
  const calls = answer.calls.map(x => checkCall(x, d))
  const uses = new Map<string, number>()
  for (const { value } of calls) uses.set(value.symbol, (uses.get(value.symbol) ?? 0) + 1)
  for (const c of calls) if (uses.get(c.value.symbol)! > 1) c.problems.push(`${c.value.symbol} has more than one call. Give one.`)

  const heldFirst = (d.investments?.positions ?? []).filter(p => p.qty > 0).sort((a, b) => (b.weight_pct ?? 0) - (a.weight_pct ?? 0)).map(p => p.symbol)
  const missing = d.brief.kind === 'morning' ? heldFirst.filter(s => !uses.has(s)).slice(0, Math.max(0, MAX_CALLS - uses.size)) : []
  const gathered = d.gaps.map(clipGap)

  if (!opts.last) {
    const errors = [...new Set([...developments, ...calls].flatMap(x => x.problems))]
    for (const part of ['headline', 'summary'] as const) {
      const problem = sentenceProblem(answer[part], d)
      if (problem) errors.push(`The ${part} ${problem}`)
    }
    if ([...answer.watch, ...answer.gaps].some(t => LINK.test(t))) errors.push(`A watch item or gap ${LINK_ERROR}`)
    if (missing.length > 0) errors.push(`The morning brief needs a call or no_view on every holding. Missing: ${missing.join(', ')}.`)
    const content = { ...answer, developments: developments.map(x => x.value), calls: calls.map(x => x.value), gaps: [...new Set([...gathered, ...answer.gaps])] }
    return { content, errors }
  }

  const kept = developments.filter(x => x.problems.length === 0).map(x => x.value)
  const dropped = developments.filter(x => x.problems.length > 0).map(x => x.value.title)
  const keptCalls = new Map<string, Call>()
  for (const { value, problems } of calls) {
    if (problems.length === 0) keptCalls.set(value.symbol, value)
    else if (heldFirst.includes(value.symbol)) keptCalls.set(value.symbol, noView(value.symbol, 'The call suggested here failed a check against the evidence.'))
  }
  for (const symbol of missing) keptCalls.set(symbol, noView(symbol, 'The analyst gave no view on this holding.'))

  let cut = 0
  const problems = new Set([...developments, ...calls].flatMap(x => x.problems))
  const clean = (text: string): string => {
    const all = sentences(text)
    const sound = all.filter((s) => {
      const problem = sentenceProblem(s, d)
      if (problem) problems.add(`The headline or summary ${problem}`)
      // A story that was taken out must not live on in the sentence that announced it.
      return problem === null && !dropped.some(title => likeness(s, title) >= 0.5)
    })
    cut += all.length - sound.length
    return sound.length === all.length ? text : sound.join(' ')
  }
  const headline = clean(answer.headline) || kept[0]?.title
  const hasViews = [...keptCalls.values()].some(c => c.action !== 'no_view')
  const summary = clean(answer.summary) || (kept.length > 0 || hasViews ? clip(kept.map(x => x.title).join('. ') || 'See the calls below.', 1200) : '')
  // With every finding taken out, what is left would be an introduction to nothing.
  const gutted = dropped.length > 0 && kept.length === 0 && !hasViews
  if (!headline || !summary || gutted) return { content: null, errors: [...problems] }

  const removed = [
    ...count(dropped.length, 'development'),
    ...count(calls.filter(x => x.problems.length > 0).length, 'call'),
    ...count(misshapen, 'unreadable item'),
    ...count(cut, 'sentence'),
  ]
  return {
    errors: [],
    content: {
      headline, summary, developments: kept, calls: [...keptCalls.values()],
      watch: answer.watch.filter(t => !LINK.test(t)),
      gaps: [...new Set([
        ...gathered,
        ...answer.gaps.filter(t => !LINK.test(t)),
        ...(removed.length ? [`Part of the analysis was left out because it failed a check against the evidence: ${removed.join(', ')}.`] : []),
      ])],
    },
  }
}

const MAX_CALLS = 60
const GAP_CHARS = 240
const clipGap = (gap: string): string => gap.length > GAP_CHARS ? clip(gap, GAP_CHARS) : gap

export function noView(symbol: string, reason: string): Call {
  return { symbol, action: 'no_view', confidence: 0, reason, sourceIds: [], invalidation: 'Nothing to prove wrong: no view was given.' }
}
