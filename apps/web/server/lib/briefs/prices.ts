import type { Dossier } from './gather'
import { namesSymbol } from './subjects'

const CURRENCIES_OF_MARK: Record<string, readonly string[]> = {
  '$': ['USD'], 'US$': ['USD'], 'HK$': ['HKD'], 'S$': ['SGD'], 'RM': ['MYR'], '¥': ['JPY', 'CNY'], 'RMB': ['CNY'],
}
const NUMBER = '(\\d[\\d,]*(?:\\.\\d+)?)(?![\\d,.]*\\d)'
const CODE = 'USD|HKD|MYR|SGD|JPY|CNY'
// "trades at $101", "closed at HK$420", "last traded at 999 USD": a claim about a
// quote. An amount with a unit after it (billion, bn) is something else.
const PRICE_CLAIM = new RegExp(
  `\\b(?:trad(?:es?|ed|ing)|clos(?:ed|es)|(?:share|stock|last|current) price)(?:\\s+(?:is|was|at|of|near|around|about))*\\s+`
  + `(?:(US\\$|HK\\$|S\\$|RMB|RM|${CODE}|\\$|¥)\\s?${NUMBER}|${NUMBER}\\s?(${CODE})\\b)`
  + '(?!\\s*(?:k|m|mn|b|bn|t|tn|million|billion|trillion)\\b)', 'gi')
const TOLERANCE = 0.03
/** What may stand between a name and its price: "NVDA shares last traded at". */
const BETWEEN = '(?:[\'’]s)?(?:\\s+(?:has|have|had|last|now|still|currently|is|was|are|were|then|already|shares?|stock))*\\s*$'
/** A price the sentence only supposes is not a claim about today's quote. */
const CONDITION = /\b(?:if|unless|until|once|when|whether|should|would|could)\b/i

/**
 * A price in `text` that contradicts the quote of `symbol`, worded for the
 * analyst, or null. Only a sentence that names the listing itself counts:
 * wrongly rejecting a sentence costs more than missing one.
 */
export function wrongPrice(text: string, symbol: string, d: Pick<Dossier, 'quotes' | 'names'>): string | null {
  const quote = d.quotes.get(symbol)
  if (!quote?.currency) return null
  const real = [quote.price, ...(quote.previousClose ? [quote.previousClose] : [])]
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (CONDITION.test(sentence)) continue
    for (const m of sentence.matchAll(PRICE_CLAIM)) {
      const mark = (m[1] ?? m[4]!).toUpperCase()
      if (!(CURRENCIES_OF_MARK[mark] ?? [mark]).includes(quote.currency)) continue
      const claimed = Number((m[2] ?? m[3]!).replace(/,/g, ''))
      if (namesSymbol(sentence.slice(0, m.index), symbol, d.names, BETWEEN) && !real.some(p => Math.abs(claimed / p - 1) <= TOLERANCE)) {
        return `"${m[0]}" contradicts the quoted price of ${quote.price}. Leave prices out; the app shows them.`
      }
    }
  }
  return null
}
