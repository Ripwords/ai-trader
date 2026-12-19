const COMPANY_WORDS = /[,.]?\s*\b(incorporated|inc|corporation|corp|company|co|limited|ltd|plc|berhad|bhd|holdings?|group|class [a-c]|adr|sa|nv|ag|com)\b\.?/gi
/** First words many companies share, so too weak to name one of them. */
const COMMON_FIRST = new Set(['bank', 'first', 'united', 'american', 'general', 'china', 'hong', 'public', 'national', 'international', 'global', 'advanced', 'applied', 'ishares', 'vanguard', 'spdr', 'invesco'])

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Ways a text may name a listing. Tickers match in capitals only: "ON" is a company, "on" is not. */
function subjectPatterns(symbol: string, names: ReadonlyMap<string, string>): { ticker: string; name: string | null } {
  const code = symbol.slice(symbol.indexOf('.') + 1)
  const short = code.replace(/^0+(?=\d{4})/, '')
  const full = (names.get(symbol) ?? '').replace(COMPANY_WORDS, '').replace(/\s+/g, ' ').trim()
  const first = full.split(' ')[0] ?? ''
  const called = [full, ...(first.length >= 4 && !COMMON_FIRST.has(first.toLowerCase()) ? [first] : [])].filter(n => n.length >= 3)
  return {
    ticker: `(?<![\\w.])(?:${[symbol, code, short].map(escape).join('|')})(?![\\w])`,
    name: called.length ? `\\b(?:${called.map(escape).join('|')})\\b` : null,
  }
}

/** Whether `text`, followed by `after`, names the listing. */
export function namesSymbol(text: string, symbol: string, names: ReadonlyMap<string, string>, after = ''): boolean {
  const { ticker, name } = subjectPatterns(symbol, names)
  return new RegExp(ticker + after).test(text) || (name !== null && new RegExp(name + after, 'i').test(text))
}

export const mentionsSymbol = (text: string, symbol: string, names: ReadonlyMap<string, string>): boolean => namesSymbol(text, symbol, names)
