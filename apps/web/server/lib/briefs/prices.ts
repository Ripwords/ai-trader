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
  `\\b(trad(?:es?|ed|ing)|clos(?:ed|es)|(?:share|stock|last|current) price)(?:\\s+(?:is|was|at|of|near|around|about))*\\s+`
  + `(?:(US\\$|HK\\$|S\\$|RMB|RM|${CODE}|\\$|¥)\\s?${NUMBER}|${NUMBER}\\s?(${CODE})\\b)`
  + '(?!\\s*(?:k|m|mn|b|bn|t|tn|million|billion|trillion)\\b)', 'gi')
const TOLERANCE = 0.03

const FILLER = '(?:\\s+(?:has|have|had|last|now|still|currently|is|was|are|were|then|already|shares?|stock))*\\s*$'
const OWN = '(?:^|[,;:(]\\s*|\\b(?:the|its|their|this|a|and|but|that|when|while|if|as|with|at)\\s+)'
/** About the one company the text is on: "it", "the stock". Not "AMD stock", and not "gold fell and traded at". */
const IMPLIED_TRADER = new RegExp(`(?:\\b(?:it|they)|${OWN}(?:stock|shares?))${FILLER}`, 'i')
/** The same before "share price": "at a", "its". Not "AMD's". */
const IMPLIED_OWNER = new RegExp(`${OWN}$`, 'i')

/**
 * A price in `text` that contradicts the quote of `symbol`, worded for the
 * analyst, or null. Wrongly rejecting a sentence costs more than missing one,
 * so a claim counts only when it is in the quote's currency and its own
 * subject is this listing. `impliedSubject` allows "it" and "the stock".
 */
export function wrongPrice(text: string, symbol: string, d: Pick<Dossier, 'quotes' | 'names'>, opts: { impliedSubject: boolean }): string | null {
  const quote = d.quotes.get(symbol)
  if (!quote?.currency) return null
  const real = [quote.price, ...(quote.previousClose ? [quote.previousClose] : [])]
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    for (const m of sentence.matchAll(PRICE_CLAIM)) {
      const mark = (m[2] ?? m[5]!).toUpperCase()
      if (!(CURRENCIES_OF_MARK[mark] ?? [mark]).includes(quote.currency)) continue
      const before = sentence.slice(0, m.index)
      const implied = /price$/i.test(m[1]!) ? IMPLIED_OWNER : IMPLIED_TRADER
      const isSubject = namesSymbol(before, symbol, d.names, `(?:['’]s)?${FILLER}`) || (opts.impliedSubject && implied.test(before))
      const claimed = Number((m[3] ?? m[4]!).replace(/,/g, ''))
      if (isSubject && !real.some(p => Math.abs(claimed / p - 1) <= TOLERANCE)) {
        return `"${m[0]}" contradicts the quoted price of ${quote.price}. Leave prices out; the app shows them.`
      }
    }
  }
  return null
}
