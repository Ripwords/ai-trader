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
const MONEY = `(US\\$|HK\\$|S\\$|RMB|RM|${CODE}|\\$|¥)\\s?${NUMBER}(?!\\s*(?:k|m|mn|b|bn|t|tn|million|billion|trillion)\\b)`
// "$300 a month" is what a product costs, not what the share does.
const PER_UNIT = '(?!\\s+(?:an?|per|each)\\s+(?!share\\b))'
/** Looser wordings, read as today's price only where nothing in the sentence points elsewhere. */
const LOOSE_CLAIMS = [
  new RegExp(`\\b(?:(?:fell|fallen|dropped|slid|slipped|sank|declined|rose|risen|climbed|jumped|gained|surged|rallied) to|(?:is|are) priced at)\\s+${MONEY}${PER_UNIT}`, 'gi'),
  new RegExp(`,\\s+at\\s+${MONEY}(?=,)`, 'gi'),
]
const LEADING_CLAIM = new RegExp(`^at\\s+${MONEY},\\s+`, 'i')
const NOT_TODAY = new RegExp('\\b(?:(?:19|20)\\d{2}|january|february|march|april|may|june|july|august|september|october|november|december|ago|last|earlier|previously|before|after|since|briefly|intraday'
  + '|low|high|target|estimates?|forecast|expected|fair value|offer|becomes?|dividend|earnings per share|eps)\\b', 'i')
const TOLERANCE = 0.03
/** What may stand between a name and its price: "NVDA shares last traded at". */
const BETWEEN = '(?:[\'’]s)?(?:\\s+(?:has|have|had|last|now|still|currently|is|was|are|were|then|already|shares?|stock))*\\s*$'
/** A price the sentence only supposes is not a claim about today's quote. */
const CONDITION = /\b(?:if|unless|until|once|when|whether|should|would|could)\b/i

function looseClaims(sentence: string, symbol: string, names: Dossier['names']): RegExpMatchArray[] {
  if (NOT_TODAY.test(sentence)) return []
  const claims = LOOSE_CLAIMS.flatMap(claim => [...sentence.matchAll(claim)])
    .filter(m => namesSymbol(sentence.slice(0, m.index), symbol, names, BETWEEN))
  const leading = LEADING_CLAIM.exec(sentence)
  if (leading) {
    const words = sentence.slice(leading[0].length).split(/\s+/).slice(0, 4)
    const upTo = words.findIndex((_, i) => namesSymbol(words.slice(0, i + 1).join(' '), symbol, names, '(?:[\'’]s)?[,.]?$'))
    // The sentence must open with the name: "AMD's rival NVDA" is not about AMD.
    if (upTo >= 0 && !namesSymbol(words.slice(1, upTo + 1).join(' '), symbol, names)) claims.push(leading)
  }
  return claims
}

/**
 * A price in `text` that contradicts the quote of `symbol`, worded for the
 * analyst, or null. Only a sentence that names the listing itself counts:
 * wrongly rejecting a sentence costs more than missing one.
 */
export function wrongPrice(text: string, symbol: string, d: Pick<Dossier, 'quotes' | 'names'>): string | null {
  const quote = d.quotes.get(symbol)
  if (!quote?.currency) return null
  const { currency } = quote
  const real = [quote.price, ...(quote.previousClose ? [quote.previousClose] : [])]
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (CONDITION.test(sentence)) continue
    const contradicts = (mark: string, figure: string) => {
      const claimed = Number(figure.replace(/,/g, ''))
      return (CURRENCIES_OF_MARK[mark.toUpperCase()] ?? [mark.toUpperCase()]).includes(currency) && !real.some(p => Math.abs(claimed / p - 1) <= TOLERANCE)
    }
    const wrong = [...sentence.matchAll(PRICE_CLAIM)]
      .find(m => contradicts(m[1] ?? m[4]!, m[2] ?? m[3]!) && namesSymbol(sentence.slice(0, m.index), symbol, d.names, BETWEEN))
      ?? looseClaims(sentence, symbol, d.names).find(m => contradicts(m[1]!, m[2]!))
    if (wrong) return `"${wrong[0].replace(/^[,\s]+|[,\s]+$/g, '')}" contradicts the quoted price of ${quote.price}. Leave prices out; the app shows them.`
  }
  return null
}

const WORTH = '(?:(?:forward|trailing|expected|estimated|annual|free|its|the|book|next|this|year|year[\'’]s|net|operating)\\s+){0,4}(?:earnings|profits?|sales|revenue|book(?: value)?|cash flow|ebitda|multiple|p/e|equity)'
/** A percentage, or a multiple of something a valuation is measured in. "Cut three times" is neither. */
const FIGURE = new RegExp(`(?<![\\d.,])(\\d[\\d,]*(?:\\.\\d+)?)(?:\\s?%|\\s(?:per cent|percent)\\b|(?:\\s?[x×]|\\stimes)\\s+${WORTH}\\b)`, 'gi')
const LOOSELY = /(?:\b(?:about|around|roughly|nearly|almost|approximately|over|under|above|below|more than|less than|at least|at most|up to)|~)\s*$/i
const IN_WORDS: Record<string, number> = { doubled: 100, doubling: 100, doubles: 100, tripled: 200, tripling: 200, quadrupled: 300, half: 50, halved: 50, third: 33.3, quarter: 25, 'two-thirds': 66.7, 'three-quarters': 75, tenth: 10, fifth: 20 }
/** More figures than this in one sentence, and some pair of them would give almost any result. */
const MAX_PAIRED = 3

interface Known { percentages: number[]; multiples: number[] }

function figuresIn(texts: readonly string[]): Known {
  const stated: number[] = []
  const percentages: number[] = []
  const multiples: number[] = []
  for (const text of texts) {
    for (const sentence of text.replace(/\b\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?/g, ' ').split(/(?<=[.!?;])\s+/)) {
      const found = (sentence.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map(n => Number(n.replace(/,/g, ''))).filter(n => Number.isFinite(n) && n !== 0)
      stated.push(...found, ...(sentence.toLowerCase().match(/[a-z]+(?:-[a-z]+)?/g) ?? []).flatMap(w => Object.hasOwn(IN_WORDS, w) ? IN_WORDS[w]! : []))
      // Yahoo writes 12% as 0.12, and an earnings yield is the inverse of a multiple.
      percentages.push(...found.flatMap(n => [100 / n, ...(n <= 10 && !Number.isInteger(n) ? [n * 100] : [])]))
      multiples.push(...found.flatMap(n => [100 / n, n / 100]))
      if (found.length > MAX_PAIRED) continue
      for (const [i, a] of found.entries()) {
        for (const b of found.slice(i + 1)) {
          percentages.push((a / b - 1) * 100, (b / a - 1) * 100, a / b * 100, b / a * 100)
          multiples.push(a / b, b / a)
        }
      }
    }
  }
  return { percentages: [...stated, ...percentages].map(Math.abs), multiples: [...stated, ...multiples] }
}

/**
 * Percentages and valuation multiples in `text` that no figure in `evidence`
 * gives, directly or by one step of arithmetic within a sentence. Signs,
 * rounding and "about" are forgiven: a sound figure called wrong costs a repair.
 */
export function unsupportedFigures(text: string, evidence: readonly string[]): string[] {
  const claims = text.split(/(?<=[.!?])\s+/).filter(s => !CONDITION.test(s)).flatMap(s => [...s.matchAll(FIGURE)].map(m => ({
    said: m[0], isMultiple: /(?:[x×]|times)\s/i.test(m[0]), value: Number(m[1]!.replace(/,/g, '')), unit: 10 ** -(m[1]!.split('.')[1]?.length ?? 0), loose: LOOSELY.test(s.slice(0, m.index)),
  })))
  if (!claims.length) return []
  const { percentages, multiples } = figuresIn(evidence)
  return [...new Set(claims.filter(({ value, unit, loose, isMultiple }) =>
    !(isMultiple ? multiples : percentages).some(n => Math.abs(n - value) < unit - 1e-9 || (loose && Math.abs(n - value) <= value * 0.1))).map(c => c.said))]
}
