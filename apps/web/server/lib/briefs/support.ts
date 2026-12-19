import type { BriefContent, BriefDraft, BriefSlot, CallAction, CallResearch } from '../../../types/briefs'
import { MORNING_LEAD_MS } from './slots'
import { mentionsSymbol } from './subjects'
import { tradeAdvice } from './plain'
import { noView } from './validate'

const LATE_CHECK_MS = 25 * 60_000
/** About the length of a debate. One started later would miss the brief. */
export const DEBATE_MS = 8 * 60_000

export function publicationWindow(slot: Pick<BriefSlot, 'kind' | 'slotKey' | 'dueAt'>, writtenAt = slot.dueAt) {
  if (slot.kind !== 'event' && slot.kind !== 'morning') return { publishAt: slot.dueAt, publishBy: writtenAt }
  const wait = slot.kind === 'event' ? 20 * 60_000 : slot.slotKey.startsWith('morning:NOW:') ? MORNING_LEAD_MS : 0
  // A morning brief written late, after a restart or a failed attempt, still gets time for its debates.
  const late = slot.kind === 'morning' ? +writtenAt + LATE_CHECK_MS : 0
  return { publishAt: slot.dueAt, publishBy: new Date(Math.max(+slot.dueAt + wait, late)) }
}

export function freshResearch(research: CallResearch, now: Date, deadline: Date) {
  const finished = Date.parse(research.finishedAt)
  return finished <= Math.min(+now, +deadline) && +now - finished <= 7 * 86_400_000
}

export function backedAction(action: CallAction, research: CallResearch, trimShares: number | null): CallAction | null {
  const rating = research.rating.toLowerCase()
  const verdict = research.ownerVerdict
  if (action === 'buy' || action === 'add') {
    return (rating === 'buy' || rating === 'strong-buy') && verdict === 'add' ? action : null
  }
  if (action === 'sell' && rating === 'sell' && verdict === 'sell') return 'sell'
  if ((rating === 'sell' || rating === 'reduce') && (verdict === 'trim' || verdict === 'sell')) {
    if (action === 'trim' || (action === 'sell' && trimShares && trimShares > 0)) return 'trim'
  }
  return null
}

type Call = BriefContent['calls'][number]
export const needsCheck = (c: Call) => c.action !== 'hold' && c.action !== 'no_view' && c.confidence > 50

export function nextChecks(content: BriefContent, waiting: string[], places: number) {
  if (places <= 0) return []
  const ranked = content.calls.filter(c => needsCheck(c) && waiting.includes(c.symbol))
    .sort((a, b) => b.confidence - a.confidence)
  const chosen = ranked.slice(0, places).map(c => c.symbol)
  const idea = ranked.find(c => c.action === 'buy')?.symbol
  if (idea && !chosen.includes(idea)) chosen[places - 1] = idea
  return chosen
}

// The dossier is gone by publication time. Keep the neutral introduction and names for checking prose.
export type WrittenBrief = BriefDraft & {
  intro?: Pick<BriefContent, 'headline' | 'summary'>
  names?: Record<string, string>
}

export function filterDraft(draft: WrittenBrief, decisions: ReadonlyMap<string, CallResearch>): BriefDraft {
  const { options, ...content } = draft.content
  delete content.general
  const rejected: string[] = []
  const unchecked = new Set<string>()
  const research: Record<string, CallResearch> = {}
  const changed: string[] = []
  const kept: Call[] = []
  for (const call of content.calls) {
    const { symbol, action } = call
    if (action === 'hold' || action === 'no_view') {
      kept.push(call)
      continue
    }
    const debate = needsCheck(call) && decisions.get(symbol)
    const backed = debate && backedAction(action, debate, content.figures?.positions[symbol]?.trimShares ?? null)
    if (backed !== action) changed.push(symbol)
    if (debate && !backed) rejected.push(symbol)
    if (!debate && needsCheck(call)) unchecked.add(symbol)
    if (debate && backed) {
      research[symbol] = debate
      kept.push(backed === action ? call : {
        ...call, action: backed, reason: 'The agents back selling part of it, not all.',
      })
    } else if (action !== 'buy') {
      kept.push(noView(symbol, !needsCheck(call) ? 'Not sure enough to suggest a change.'
        : debate ? 'A change was considered, but the agents did not back it.' : 'A change was considered, but the agents could not check it in time.'))
    }
  }

  const names = new Map(Object.entries(draft.names ?? {}))
  for (const idea of content.ideas?.shown ?? []) names.set(idea.symbol, idea.name)
  const mentions = (text: string, symbols = changed) => symbols.some(s => mentionsSymbol(text, s, names)
    || text.split(/[^A-Za-z0-9]+/).includes(s.slice(s.indexOf('.') + 1)))
  // News about the company stays. Only advice on a dropped call goes.
  const advises = (text: string) => mentions(text) && tradeAdvice(text, mentions)
  // Another call's reasoning is not news, so any word of advice on a dropped one is enough.
  const leaks = (text: string) => mentions(text) && /\b(buy|add|trim|sell|exit|reduce|accumulate|unload)\b/i.test(text)
  const developments = content.developments.filter(d => ![d.title, d.meaning, d.counterpoint].some(advises))
  const calls = kept.map(c => ({
    ...c,
    reason: leaks(c.reason) ? 'The original explanation relied on another call that did not pass its checks.' : c.reason,
    invalidation: leaks(c.invalidation) ? 'No separate test was given for this call.' : c.invalidation,
  }))
  const intro = advises(content.headline) || advises(content.summary)
    ? draft.intro ?? { headline: 'Portfolio update', summary: 'Only calls supported by a recent debate are included.' }
    : {}
  if (!calls.some(needsCheck)) {
    const tradesRejected = (text: string) => text.split(/(?:[.!?](?=\s)|[;–—])/).some(sentence =>
      mentions(sentence, rejected) && /\b(buy(?:ing)?|bought|add(?:ing|ed)?|trim(?:ming|med)?|sell(?:ing)?|sold|exit|reduce|accumulate|unload|top up|purchase|invest|allocate|put .* into)\b/i.test(sentence))
    const option = options?.find(o => (o.symbol === null || !rejected.includes(o.symbol)) && !tradesRejected(o.text))
    if (option) content.general = option.symbol && unchecked.has(option.symbol) ? { ...option, unchecked: true } : option
    else if (draft.planStep) content.general = draft.planStep
  }
  const used = new Set([...developments, ...calls].flatMap(c => c.sourceIds))
  for (const id of content.general?.sourceIds ?? []) used.add(id)
  const ideas = content.ideas
  const recorded = calls.flatMap(c => {
    const row = draft.calls.find(r => r.symbol === c.symbol)
    if (!row || c.action === 'no_view') return []
    return [{ ...row, action: c.action, reason: c.reason, invalidation: c.invalidation, qty: c.action === 'sell' ? row.qty : null }]
  })
  return {
    content: {
      ...content, ...intro, calls, research, developments, gaps: content.gaps.filter(t => !leaks(t)), watch: content.watch.filter(t => !advises(t)),
      ...(ideas && { ideas: { ...ideas, shown: ideas.shown.filter(i => research[i.symbol]) } }),
    },
    calls: recorded,
    sources: draft.sources.filter(s => used.has(s.id)),
  }
}

export interface Check {
  symbol: string
  runId: string | null
  status: string | null
  started: boolean
  error: string | null
}

export function planChecks(
  content: BriefContent, checks: Check[], latest: ReadonlyMap<string, CallResearch>,
  running: { symbol: string, id: string } | null, places: number, now: Date, deadline: Date,
) {
  const updates: Pick<Check, 'symbol' | 'runId' | 'error'>[] = []
  const decisions = new Map<string, CallResearch>()
  const candidates: string[] = []
  let waiting = false
  for (const { symbol, runId, started, status, error } of checks) {
    const decision = latest.get(symbol)
    if (error) continue
    if ((started && !runId) || (runId && status !== 'complete' && status !== 'running')) {
      updates.push({ symbol, runId, error: 'The debate did not finish.' })
    } else if (now < deadline && (status === 'running' || (!runId && running?.symbol === symbol))) {
      waiting = true
      if (!runId && running) updates.push({ symbol, runId: running.id, error: null })
    } else if (decision && freshResearch(decision, now, deadline) && status !== 'running') {
      decisions.set(symbol, decision)
      if (runId !== decision.runId) updates.push({ symbol, runId: decision.runId, error: null })
    } else if (runId || now >= deadline || (!running && +now + DEBATE_MS > +deadline)) {
      updates.push({ symbol, runId, error: 'No recent decision was ready in time.' })
    } else {
      candidates.push(symbol)
    }
  }
  const selected = nextChecks(content, candidates, places)
  for (const symbol of candidates) {
    if (!selected.includes(symbol)) updates.push({ symbol, runId: null, error: 'No debate allowance left.' })
  }
  return { updates, decisions, waiting: waiting || selected.length > 0, next: running ? undefined : selected[0] }
}
