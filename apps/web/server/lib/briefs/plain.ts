import type { BriefContent } from '../../../types/briefs'
import { toYahooSymbol } from '../yahoo'
import type { Dossier } from './gather'

const signed = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`

/** Stop before the first word that would cross a limit. Prefer a complete sentence. */
export function shorten(text: string, chars: number, words = Infinity, sentences = Infinity, figures = Infinity): string {
  let end = 0
  let sentence = 0
  for (const match of text.matchAll(/\S+/g)) {
    const word = match[0]
    figures -= word.match(/\d+(?:[.,]\d+)*/g)?.length ?? 0
    const next = match.index + word.length
    if (--words < 0 || sentences <= 0 || figures < 0 || next > chars) {
      if (sentence) return text.slice(0, sentence)
      const head = text.slice(0, end)
      return `${head.length < chars ? head : head.replace(/\s*\S+$/, '')}…`
    }
    end = next
    if (/[.!?]["”’)]?$/.test(word) && !/^(?:[A-Z]\.){2,}$/.test(word)) {
      sentence = end
      sentences--
    }
  }
  return text.trim()
}

export const clipGap = (gap: string): string => shorten(gap, 160)

/** A headline and summary from the items that passed their checks, so that nothing rejected lives on in prose. */
export function plainIntroduction(d: Dossier, developments: BriefContent['developments']): Pick<BriefContent, 'headline' | 'summary'> {
  const inv = d.investments
  const move = inv?.total_day_change_pct ?? null
  const summary = [
    inv === null ? 'The investments could not be read.' : `${inv.positions.length} holding${inv.positions.length === 1 ? '' : 's'}${move === null ? '' : `, ${signed(move)} together since the previous close`}.`,
    ...(d.movers.length ? [`Largest effects: ${d.movers.slice(0, 3).map(m => `${toYahooSymbol(m.symbol)} ${signed(m.changePct)}`).join(', ')}.`] : []),
  ].join(' ')
  return {
    headline: developments[0]?.title ?? (move === null ? 'The investment move is unknown' : `Investments ${signed(move)} since the previous close`),
    summary: shorten(summary, 320, 40, 2),
  }
}
