import type { BriefContent } from '../../../types/briefs'
import { toYahooSymbol } from '../yahoo'
import type { Dossier } from './gather'

type Kept = Pick<BriefContent, 'developments' | 'calls'>

const signed = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`

/** "Hold NVDA, AMZN. Trim AMD." Null when no call takes a view. */
function callsInWords(calls: BriefContent['calls']): string | null {
  const byAction = new Map<string, string[]>()
  for (const { action, symbol } of calls) if (action !== 'no_view') byAction.set(action, [...(byAction.get(action) ?? []), toYahooSymbol(symbol)])
  return [...byAction].map(([action, symbols]) => `${action[0]!.toUpperCase()}${action.slice(1)} ${symbols.join(', ')}`).join('. ') || null
}

/** What the account did, in sentences the app writes itself. */
export function dataInWords(d: Dossier): string {
  const inv = d.investments
  const move = inv?.total_day_change_pct ?? null
  return [
    inv === null ? 'The investments could not be read.' : `${inv.positions.length} holding${inv.positions.length === 1 ? '' : 's'}${move === null ? '' : `, ${signed(move)} together since the previous close`}.`,
    ...(d.movers.length ? [`Largest effects: ${d.movers.slice(0, 3).map(m => `${toYahooSymbol(m.symbol)} ${signed(m.changePct)}`).join(', ')}.`] : []),
  ].join(' ')
}

/** A headline and summary from the items that passed their checks, so that nothing rejected lives on in prose. */
export function plainIntroduction(d: Dossier, { developments, calls }: Kept): Pick<BriefContent, 'headline' | 'summary'> {
  const views = callsInWords(calls)
  const move = d.investments?.total_day_change_pct ?? null
  return {
    headline: developments[0]?.title ?? (views && views.length <= 160 ? views : null) ?? (move === null ? 'No new view today' : `Investments ${signed(move)} since the previous close`),
    summary: [
      ...(views ? [`${views}.`] : []),
      ...(developments.length ? [`${developments.slice(0, 4).map(x => x.title.replace(/[.\s]+$/, '')).join('. ')}.`] : []),
      dataInWords(d),
    ].join(' ').slice(0, 1200),
  }
}
