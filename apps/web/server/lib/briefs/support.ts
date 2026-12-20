import type { BriefContent, BriefDraft, BriefSlot, CallAction, CallResearch } from '../../../types/briefs'
import { symbolKey } from './listing'
import { MORNING_LEAD_MS } from './slots'
import { mentionsSymbol } from './subjects'
import { tradeAdvice } from './plain'
import { noView } from './validate'

const TRADE = /\b(buy(?:ing)?|bought|add(?:ing|ed)?|trim(?:ming|med)?|sell(?:ing)?|sold|exit(?:ing)?|reduc(?:e|ing)|accumulat(?:e|ing)|unload(?:ing)?|top up|purchase|invest|allocate|put .* into|cut(?:ting)?|scal(?:e|ing) back|lighten(?:ing)?|offload(?:ing)?|increas(?:e|ing))\b/i
const POSITION_TRADE = /\b(?:increase|reduce|cut|scale back|lighten|offload|sell|trim|exit) (?:the |your |our |this )?(?:position|stake|holding|exposure)\b/i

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
  triggerSourceIds?: string[]
  droppedIdea?: string
}

export function filterDraft(draft: WrittenBrief, decisions: ReadonlyMap<string, CallResearch>): BriefDraft {
  const { options, ...content } = draft.content
  delete content.general
  const rejected = draft.droppedIdea ? [draft.droppedIdea] : []
  const unchecked = new Set<string>()
  const research: Record<string, CallResearch> = {}
  const changed = [...rejected]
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
  const mentions = (text: string) => changed.some(s => mentionsSymbol(text, s, names)
    || text.split(/[^A-Za-z0-9]+/).includes(s.slice(s.indexOf('.') + 1)))
  // News about the company stays. Only advice on a dropped call goes.
  const advises = (text: string) => mentions(text) && tradeAdvice(text, mentions)
  const leaks = (text: string) => changed.length > 0 && (POSITION_TRADE.test(text) || (mentions(text) && TRADE.test(text)))
  const developments = content.developments.filter(d => ![d.title, d.meaning, d.counterpoint].some(advises))
  const calls = kept.map(c => ({
    ...c,
    reason: leaks(c.reason) ? 'The original explanation relied on another call that did not pass its checks.' : c.reason,
    invalidation: leaks(c.invalidation) ? 'No separate test was given for this call.' : c.invalidation,
  }))
  const intro = leaks(`${content.headline} ${content.summary}`)
    ? draft.intro ?? { headline: 'Portfolio update', summary: 'Only calls supported by a recent debate are included.' }
    : {}
  if (!calls.some(needsCheck)) {
    const option = options?.find(o => {
      if (o.symbol && rejected.includes(o.symbol)) return false
      if (o.symbol && changed.includes(o.symbol) && TRADE.test(o.text)) return false
      return !o.text.split(/(?:[.!?](?=\s)|[;–—])/).some(leaks)
    })
    if (option) content.general = option.symbol && unchecked.has(option.symbol) ? { ...option, unchecked: true } : option
    else if (draft.planStep) content.general = draft.planStep
  }
  const used = new Set([...developments, ...calls].flatMap(c => c.sourceIds))
  for (const id of draft.triggerSourceIds ?? []) used.add(id)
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
  runError?: string | null
  startedAt?: Date | null
  finishedAt?: Date | null
  deep?: string | null
  fast?: string | null
  retried?: boolean
}

interface DebateJobs {
  updatedAt: Date
  deep: string | null
  fast: string | null
}

const LIMIT_ERROR = 'The plan limit was reached.'

// The debate stream keeps the runner's message but loses its typed 'limit' outcome.
function planLimit(check: Pick<Check, 'status' | 'runError'>) {
  return check.status === 'failed' && check.runError?.match(/^(?:Claude Code|Codex) reached its plan limit(?:; it resets at (\S+))?\./)
}

export function countsAgainstLimit(check: Pick<Check, 'started' | 'status' | 'runError'>) {
  return check.started && !planLimit(check)
}

function limitHolds(check: Check, now: Date, jobs?: DebateJobs) {
  const limit = planLimit(check)
  if (!limit || !check.startedAt) return false
  if (jobs && jobs.updatedAt > check.startedAt
    && (!check.deep || !check.fast || jobs.deep !== check.deep || jobs.fast !== check.fast)) return false
  const reset = Date.parse(limit[1] ?? '')
  return +now < (Number.isFinite(reset) ? reset : +(check.finishedAt ?? check.startedAt) + 3_600_000)
}

export function planChecks(
  content: BriefContent, checks: Check[], latest: ReadonlyMap<string, CallResearch>,
  running: { symbol: string, id: string } | null, places: number, now: Date, deadline: Date, jobs?: DebateJobs,
) {
  const updates: (Pick<Check, 'symbol' | 'runId' | 'error'> & { started?: false })[] = []
  const decisions = new Map<string, CallResearch>()
  const candidates: Check[] = []
  const retries: string[] = []
  const blocked = checks.some(check => limitHolds(check, now, jobs))
  const tooLate = now >= deadline || (!running && +now + DEBATE_MS > +deadline)
  let waiting = false
  for (const check of checks) {
    const { symbol, runId, started, status, error } = check
    if (error && error !== LIMIT_ERROR) continue
    const decision = latest.get(symbol)
    const limited = planLimit(check)
    if ((started && !runId) || (runId && !limited && status !== 'complete' && status !== 'running')) {
      updates.push({ symbol, runId, error: 'The debate did not finish.' })
    } else if (!blocked && now < deadline && (status === 'running' || (!runId && running && symbolKey(running.symbol) === symbolKey(symbol)))) {
      waiting = true
      if (!runId && running) updates.push({ symbol, runId: running.id, error: null })
    } else if (decision && freshResearch(decision, now, deadline) && (blocked || status !== 'running')) {
      decisions.set(symbol, decision)
      // Until delivery the failed run is still the evidence that the limit holds.
      if (limited && blocked) continue
      if (runId !== decision.runId || error) updates.push({ symbol, runId: decision.runId, error: null, ...(limited && { started: false }) })
    } else if (blocked || (limited && (check.retried || places <= 0 || tooLate))) {
      if (!error) updates.push({ symbol, runId, error: LIMIT_ERROR })
    } else if ((runId && !limited) || tooLate) {
      updates.push({ symbol, runId, error: 'No recent decision was ready in time.' })
    } else {
      candidates.push(check)
    }
  }
  const selected = nextChecks(content, candidates.map(c => c.symbol), places)
  const next = running ? undefined : selected[0]
  for (const { symbol, runId, error } of candidates) {
    // A running or selected debate may still give its place back.
    if (!waiting && !selected.length) {
      updates.push({ symbol, runId, error: 'No debate allowance left.' })
    } else if (symbol === next && (runId || error)) {
      if (runId) retries.push(symbol)
      updates.push({ symbol, runId: null, error: null, started: false })
    }
  }
  return { updates, decisions, retries, waiting: waiting || selected.length > 0, next }
}
