import { toYahooSymbol } from '../yahoo'

const COMPANY_WORDS = /[,.]?\s*\b(incorporated|inc|corporation|corp|company|co|limited|ltd|plc|berhad|bhd|holdings?|group|class [a-c]|adr|sa|nv|ag|com)\b\.?/gi
/** First words many companies share, so too weak to name one of them. */
const COMMON_FIRST = new Set(['bank', 'first', 'united', 'american', 'general', 'china', 'hong', 'public', 'national', 'international', 'global', 'advanced', 'applied', 'ishares', 'vanguard', 'spdr', 'invesco'])

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Ways a text may name a listing. Tickers match in capitals only: "ON" is a
 * company, "on" is not. One or two letters are too often a word or initials,
 * so they count only as $A, NYSE: A or US.A.
 */
function subjectPatterns(symbol: string, names: ReadonlyMap<string, string>): { ticker: string; name: string | null } {
  const code = symbol.slice(symbol.indexOf('.') + 1)
  const spellings = [...new Set([symbol, code, code.replace(/^0+(?=\d{4})/, ''), toYahooSymbol(symbol)])].map(escape)
  const explicit = [escape(symbol), `\\$${code}`, `(?:NYSE|NASDAQ|Nasdaq|AMEX|ARCA)\\s?:\\s?${code}`]
  const full = (names.get(symbol) ?? '').replace(COMPANY_WORDS, '').replace(/\s+/g, ' ').trim()
  const first = full.split(' ')[0] ?? ''
  const called = [full, ...(first.length >= 4 && !COMMON_FIRST.has(first.toLowerCase()) ? [first] : [])]
    // A tracker without a name repeats the ticker, and "now" is not ServiceNow.
    .filter(n => n.length >= 3 && n.toUpperCase() !== code)
  return {
    ticker: `(?<![\\w.])(?:${(/^[A-Z]{1,2}$/.test(code) ? explicit : spellings).join('|')})(?![\\w])`,
    name: called.length ? `\\b(?:${called.map(escape).join('|')})\\b` : null,
  }
}

/** Whether `text`, followed by `after`, names the listing. */
export function namesSymbol(text: string, symbol: string, names: ReadonlyMap<string, string>, after = ''): boolean {
  const { ticker, name } = subjectPatterns(symbol, names)
  return new RegExp(ticker + after).test(text) || (name !== null && new RegExp(name + after, 'i').test(text))
}

export const mentionsSymbol = (text: string, symbol: string, names: ReadonlyMap<string, string>): boolean => namesSymbol(text, symbol, names)
