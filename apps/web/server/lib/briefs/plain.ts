import { WEEKEND_LIMITS, type BriefContent, type BriefOption } from '../../../types/briefs'
import { toYahooSymbol } from '../yahoo'
import { isWeekendBrief } from './calendar'
import type { Dossier } from './gather'
import { coverageNote } from './present'
import { mentionsSymbol } from './subjects'

const signed = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`

/** Stop before the first word that would cross a limit. Prefer a complete sentence. */
export function shorten(text: string, chars: number): string {
  text = text.trim()
  if (text.length <= chars) return text
  let end = 0
  let sentence = 0
  for (const match of text.matchAll(/\S+/g)) {
    const word = match[0]
    const next = match.index + word.length
    if (next > chars) {
      if (sentence) return text.slice(0, sentence)
      const head = text.slice(0, end)
      return `${head.length < chars ? head : head.replace(/\s*\S+$/, '')}…`
    }
    end = next
    if (/[.!?]["”’)]?$/.test(word) && !/^(?:[A-Z]\.){2,}$/.test(word)) {
      sentence = end
    }
  }
  return text
}

export const clipGap = (gap: string): string => shorten(gap, 160)

const SPORT_OR_CELEBRITY = /\b(football|soccer|cricket|badminton|tennis|premier league|champions league|world cup|grand slam|celebrity|pop star|film star|red carpet)\b/i

export function plainHeadlines(d: Dossier): BriefContent['developments'] {
  if (!isWeekendBrief(d.brief)) return []
  const named = namesCompany(d)
  const stories = d.book.items().filter(i => i.area && !SPORT_OR_CELEBRITY.test(i.title)
    && !tradeAdvice(i.title, named) && !/https?:\/\/|www\./i.test(i.title))
    .sort((a, b) => Number(a.reported) - Number(b.reported) || b.copies - a.copies)
  const counts = { local: 0, global: 0 }
  return stories.flatMap(({ area, id, title, reported }) => {
    if (!area || ++counts[area] > WEEKEND_LIMITS[area]) return []
    return [{
      area, title: shorten(title, 100), evidence: 'reported' as const, sourceIds: [id], symbols: [], isNew: !reported,
      meaning: 'The impact has not been assessed.', counterpoint: 'This report has not been independently checked.',
    }]
  })
}

/** A headline and summary from the items that passed their checks, so that nothing rejected lives on in prose. */
export function plainIntroduction(d: Dossier, developments: BriefContent['developments']): Pick<BriefContent, 'headline' | 'summary'> {
  const weekend = isWeekendBrief(d.brief)
  if (weekend && developments.length) {
    const lead = developments.find(x => x.isNew && x.area !== 'holdings') ?? developments[0]!
    return { headline: lead.title, summary: lead.meaning }
  }
  const inv = d.investments
  const move = inv?.total_day_change_pct ?? null
  const coverage = coverageNote(inv?.day_change_coverage_pct)
  const qualified = coverage ? ` (${coverage})` : ''
  const summary = [
    inv === null ? 'The investments could not be read.' : `${inv.positions.length} holding${inv.positions.length === 1 ? '' : 's'}${move === null ? '' : `, ${signed(move)} together since the previous close${qualified}`}.`,
    ...(d.movers.length ? [`Largest effects: ${d.movers.slice(0, 3).map(m => `${toYahooSymbol(m.symbol)} ${signed(m.changePct)}`).join(', ')}.`] : []),
  ].join(' ')
  return {
    headline: weekend ? 'Last session figures' : developments[0]?.title ?? (move === null ? 'The investment move is unknown' : `Investments ${signed(move)} since the previous close${qualified}`),
    summary: shorten(summary, 320),
  }
}

export function planStep({ plan, monthlyContribution }: Pick<Dossier, 'plan' | 'monthlyContribution'>): BriefOption | undefined {
  const bucket = plan?.allocation_rows.filter(r => r.target_pct > 0).sort((a, b) => a.drift_pct - b.drift_pct)[0]
  if (!plan || !bucket) return
  const money = monthlyContribution ? `this month’s ${plan.base_currency} ${monthlyContribution.toLocaleString('en-US')}` : 'your next contribution'
  const text = bucket.drift_pct < 0
    ? `When allocating ${money}, prioritise ${bucket.label}. It is ${-bucket.drift_pct} percentage point${bucket.drift_pct === -1 ? '' : 's'} below its ${bucket.target_pct}% target.`
    : `Allocate ${money} in line with your targets. Check ${bucket.label} against its ${bucket.target_pct}% target before adding more.`
  return { symbol: null, text, sourceIds: ['data-plan'] }
}

const INTRO = /^(?:(?:please|now|then|let['’]s|you (?:can|should|must|could)|(?:i|we)(?:['’]d| (?:would|should|can|recommend))|consider|(?:it(?:['’]s| is) )?time to|a good time to|an? (?:opportunity|chance) to|my pick is to|worth)\s+)+/i
const ACTION = /^(buy|add|trim|sell|cut|cutting|scale back|scaling back|lighten|lightening|offload|offloading|increase|increasing|accumulate|exit|reduce|buying|adding|trimming|selling|accumulating|exiting|reducing)\s+(.+)/i
const RATING = /^(.+?)\s+(?:(?:is|looks like|remains|becomes) (?:now |still )?(?:a |an )?(?:strong )?(?:buy|add|trim|sell)|(?:should|must) be (?:bought|added to(?=[.!?]?$)|trimmed|sold))\b(?!-)/i

/** Whether the words name a company this brief is about. */
export function namesCompany(d: Dossier): (words: string) => boolean {
  const symbols = new Set([...d.names.keys(), ...d.positions.keys(), ...d.quotes.keys(), ...d.mentions, ...d.openCalls.map(c => c.symbol)])
  return words => [...symbols].some(symbol => mentionsSymbol(words, symbol, d.names))
}

/** Advice to trade, as opposed to news about what others bought or sold. */
export function tradeAdvice(text: string, named: (words: string) => boolean): boolean {
  const target = (words: string) => /\b(?:shares?|stock|stake|position|holdings?|exposure)\b/i.test(words) || named(words)
  const line = text.replace(/[*_#]/g, '').replace(/\s+/g, ' ').trim()
  // Start at a clause boundary so reports of what another investor should do stay intact.
  return line.split(/(?:[.!?](?=\s)|[,:;–—])\s*/).some(clause => {
    const direct = clause.replace(INTRO, '')
    const action = ACTION.exec(direct)
    if (action) {
      if (direct === clause && /ing$/i.test(action[1]!)) return false
      const object = action[2]!.split(/\s+(?:with|from|for|by)\s+/i, 1)[0]!
      return target(object.split(' ', 4).join(' '))
    }
    const subject = RATING.exec(clause)?.[1]
    return !!subject && !/(?:['’]s|\b(?:says?|said|thinks?|believes?|rates?|its|their))\b/i.test(subject) && target(subject)
  })
}
