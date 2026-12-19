import type { ZodIssue } from 'zod'
import { briefContentSchema, type BriefContent } from '../../../types/briefs'
import { toYahooSymbol } from '../yahoo'
import type { Dossier } from './gather'

export interface ValidatedBrief {
  /** Null when the answer does not have the shape of a brief at all. */
  content: BriefContent | null
  /** What is wrong, worded for the analyst to fix. Empty means publishable. */
  errors: string[]
}

type Call = BriefContent['calls'][number]

/** What the owner has of a symbol. `unknown` when an account that could hold it was not read. */
export type Stake = 'held' | 'locked' | 'not_held' | 'unknown'

export function stakeOf(d: Dossier, symbol: string): Stake {
  const yahoo = toYahooSymbol(symbol)
  if (d.lockedSymbols.includes(symbol) || d.lockedSymbols.includes(yahoo)) return 'locked'
  if (d.investments?.positions.some(p => p.symbol === symbol && p.qty > 0)) return 'held'
  if (d.netWorth?.positions.some(p => (p.symbol === yahoo || p.symbol === symbol) && p.quantity > 0)) return 'held'
  return d.investments && d.investments.unread_accounts.length === 0 ? 'not_held' : 'unknown'
}

/** Every symbol the brief may name, under each way of writing it: US.NVDA and NVDA, HK.00700 and 0700.HK. */
function symbolIndex(d: Dossier): Map<string, string> {
  const index = new Map<string, string>()
  const symbols = [...d.investments?.positions.map(p => p.symbol) ?? [], ...d.quotes.keys(), ...d.openCalls.map(c => c.symbol), ...d.netWorth?.positions.map(p => p.symbol) ?? []]
  for (const symbol of symbols) {
    for (const spelling of [symbol, toYahooSymbol(symbol)]) {
      if (!index.has(spelling.toUpperCase())) index.set(spelling.toUpperCase(), symbol)
    }
  }
  return index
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

// "trades at $101", "closed at HK$420": a claim about the quote. An amount with
// a unit after it (billion, bn) is something else.
const PRICE_CLAIM = /\b(?:trad(?:es?|ed|ing)|clos(?:ed|es)|(?:share|stock|last|current|market) price)(?:\s+(?:is|was|at|of|near|around|about))*\s+(?:US\$|HK\$|S\$|RM|USD|HKD|MYR|SGD|JPY|CNY|\$|¥)\s?(\d[\d,]*(?:\.\d+)?)(?![\d,.]*\d)(?!\s*(?:k|m|mn|b|bn|t|tn|million|billion|trillion)\b)/gi
const PRICE_TOLERANCE = 0.03

function wrongPrice(text: string, symbol: string, d: Dossier): string | null {
  const quote = d.quotes.get(symbol)
  if (!quote) return null
  const real = [quote.price, ...(quote.previousClose ? [quote.previousClose] : [])]
  for (const m of text.matchAll(PRICE_CLAIM)) {
    const claimed = Number(m[1]!.replace(/,/g, ''))
    if (!real.some(p => Math.abs(claimed / p - 1) <= PRICE_TOLERANCE)) return m[0]
  }
  return null
}

function positionError(call: Call, stake: Stake): string | null {
  const { symbol, action } = call
  if (action === 'no_view') return null
  switch (stake) {
    case 'unknown': return `${symbol}: the owner's position could not be read, so the only allowed action is no_view.`
    case 'locked': return `${symbol} is locked: the owner cannot trade it. Use no_view or leave it out.`
    case 'held': return action === 'buy' ? `${symbol} is already held, so buying more is "add", not "buy".` : null
    case 'not_held': return action === 'buy' ? null : `${symbol} is not held, so "${action}" makes no sense. Only buy or no_view is possible.`
  }
}

/**
 * Checks an answer against what was gathered. Small things with one right fix
 * are fixed here; anything that needs judgement is returned as an error.
 * `last` is for the final try: a holding still without a call gets no_view.
 */
export function validateBrief(input: unknown, d: Dossier, opts: { last?: boolean } = {}): ValidatedBrief {
  let parsed = briefContentSchema.safeParse(input)
  if (!parsed.success) parsed = briefContentSchema.safeParse(cutToLimits(input, parsed.error.issues))
  if (!parsed.success) return { content: null, errors: parsed.error.issues.map(i => `${i.path.join('.') || 'answer'}: ${i.message}`) }

  const errors: string[] = []
  const index = symbolIndex(d)
  const symbolOf = (raw: string, where: string): string => {
    const known = index.get(raw.trim().toUpperCase())
    if (!known) errors.push(`${where}: ${raw} is not a symbol in the evidence. Use a listed symbol, or name the company in the text instead.`)
    return known ?? raw
  }
  const sourcesOf = (ids: readonly string[], where: string): string[] => {
    for (const id of ids) {
      if (!d.book.get(id)) errors.push(`${where}: ${id} is not a source id in the evidence.`)
    }
    return [...new Set(ids)]
  }
  const checkPrice = (text: string, symbol: string, where: string) => {
    const claim = wrongPrice(text, symbol, d)
    if (claim) errors.push(`${where}: "${claim}" contradicts the quoted price of ${d.quotes.get(symbol)!.price}. Leave prices out; the app shows them.`)
  }

  const developments = parsed.data.developments.map((dev) => {
    const where = `development "${dev.title}"`
    const sourceIds = sourcesOf(dev.sourceIds, where)
    const symbols = [...new Set(dev.symbols.map(s => symbolOf(s, where)))]
    if (symbols.length === 1) checkPrice(`${dev.title}. ${dev.meaning} ${dev.counterpoint}`, symbols[0]!, where)
    const sources = sourceIds.flatMap(id => d.book.get(id) ?? [])
    return {
      ...dev,
      sourceIds,
      symbols,
      evidence: dev.evidence === 'confirmed' && sources.every(s => s.kind === 'news') ? 'reported' as const : dev.evidence,
      isNew: dev.isNew && !(sources.length > 0 && sources.every(s => s.reported)),
    }
  })

  const calls = parsed.data.calls.map((raw): Call => {
    const call = { ...raw, symbol: symbolOf(raw.symbol, 'call'), sourceIds: sourcesOf(raw.sourceIds, `call on ${raw.symbol}`) }
    if (!index.has(call.symbol.toUpperCase())) return call
    const problem = positionError(call, stakeOf(d, call.symbol))
    if (problem) errors.push(problem)
    if (call.action !== 'no_view' && call.sourceIds.length === 0) errors.push(`${call.symbol}: "${call.action}" cites no source. Cite the evidence behind it, or use no_view.`)
    checkPrice(`${call.reason} ${call.invalidation}`, call.symbol, `call on ${call.symbol}`)
    return call
  })
  const seen = new Set<string>()
  for (const { symbol } of calls) {
    if (seen.has(symbol)) errors.push(`${symbol} has more than one call. Give one.`)
    seen.add(symbol)
  }

  if (d.brief.kind === 'morning') {
    const held = (d.investments?.positions ?? []).filter(p => p.qty > 0).sort((a, b) => (b.weight_pct ?? 0) - (a.weight_pct ?? 0)).map(p => p.symbol)
    const missing = held.filter(s => !seen.has(s)).slice(0, Math.max(0, MAX_CALLS - calls.length))
    if (opts.last) calls.push(...missing.map(s => noView(s, 'The analyst gave no view on this holding.')))
    else if (missing.length > 0) errors.push(`The morning brief needs a call or no_view on every holding. Missing: ${missing.join(', ')}.`)
  }

  const content: BriefContent = { ...parsed.data, developments, calls, gaps: [...new Set([...d.gaps.map(g => clipGap(g)), ...parsed.data.gaps])] }
  const prose = [
    content.headline, content.summary, ...content.watch, ...parsed.data.gaps,
    ...developments.flatMap(x => [x.title, x.meaning, x.counterpoint]),
    ...calls.flatMap(x => [x.reason, x.invalidation]),
  ]
  if (prose.some(text => LINK.test(text))) errors.push('A text contains a link. Never write one; cite the source id and the app adds the link.')
  return { content, errors }
}

const MAX_CALLS = 60
const GAP_CHARS = 240
const clipGap = (gap: string): string => gap.length > GAP_CHARS ? clip(gap, GAP_CHARS) : gap

export function noView(symbol: string, reason: string): Call {
  return { symbol, action: 'no_view', confidence: 0, reason, sourceIds: [], invalidation: 'Nothing to prove wrong: no view was given.' }
}
