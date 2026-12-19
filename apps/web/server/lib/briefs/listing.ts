/** moomoo market prefix and the Yahoo suffix of the same exchange. US tickers carry no suffix. */
const SUFFIX_OF_PREFIX: ReadonlyMap<string, string> = new Map([
  ['US', ''], ['HK', 'HK'], ['SH', 'SS'], ['SZ', 'SZ'], ['MY', 'KL'], ['SG', 'SI'], ['JP', 'T'], ['AU', 'AX'], ['CA', 'TO'],
])
const PREFIX_OF_SUFFIX: ReadonlyMap<string, string> = new Map(
  [...SUFFIX_OF_PREFIX].filter(([, suffix]) => suffix).map(([prefix, suffix]) => [suffix, prefix]),
)

/**
 * What a symbol names. `symbol` is one spelling per thing, so two ways of
 * writing a listing compare equal: HK.0700, 0700.HK and HK.00700.
 */
export type Listing =
  /** An ordinary security on an exchange, as moomoo writes it. `bare` when the market was left out. */
  | { kind: 'listed'; symbol: string; bare: boolean }
  /** An index, a future, a pair, an option or the tracker's own id. */
  | { kind: 'other'; symbol: string }
  /** The market prefix contradicts the code: US.0700.HK. */
  | { kind: 'invalid'; symbol: string }

export function parseListing(raw: string): Listing {
  const whole = raw.trim().toUpperCase()
  const prefixed = whole.match(/^([A-Z]{2})\.(.+)$/)
  let prefix = prefixed && SUFFIX_OF_PREFIX.has(prefixed[1]!) ? prefixed[1]! : null
  let code = prefix ? prefixed![2]! : whole

  const suffixed = code.match(/^(.+)\.([A-Z]{1,2})$/)
  const exchange = suffixed ? PREFIX_OF_SUFFIX.get(suffixed[2]!) : undefined
  if (exchange) {
    if (prefix && prefix !== exchange) return { kind: 'invalid', symbol: whole }
    prefix = exchange
    code = suffixed![1]!
  }
  const bare = !prefix
  if (bare && !/^[A-Z][A-Z0-9]{0,5}([.-][A-Z]{1,2})?$/.test(code)) return { kind: 'other', symbol: whole }

  const listed = (c: string): Listing => ({ kind: 'listed', symbol: `${prefix ?? 'US'}.${c}`, bare })
  const invalid: Listing = { kind: 'invalid', symbol: whole }
  const other: Listing = { kind: 'other', symbol: whole }
  switch (prefix ?? 'US') {
    case 'US':
      if (/^[A-Z]{1,5}([.-][A-Z]{1,2})?$/.test(code)) return listed(code.replace('-', '.'))
      return /^\d/.test(code) ? invalid : other
    case 'HK':
      if (/^\d{6}$/.test(code)) return other
      return /^\d{1,5}$/.test(code) ? listed(code.replace(/^0+/, '').padStart(5, '0')) : invalid
    // Index codes share the six digits: 000300 in Shanghai, 399001 in Shenzhen.
    case 'SH':
    case 'SZ':
      if (!/^\d{6}$/.test(code)) return invalid
      return (prefix === 'SH' ? /^[569]/ : /^(?!399)/).test(code) ? listed(code) : other
    case 'MY':
      return /^\d{4}[A-Z]{0,2}$/.test(code) ? listed(code) : invalid
    case 'SG':
      return /^[A-Z0-9]{3,4}$/.test(code) ? listed(code) : invalid
    case 'JP':
      return /^\d[0-9A-Z]\d[0-9A-Z]$/.test(code) ? listed(code) : invalid
    case 'AU':
      return /^[A-Z0-9]{3,5}$/.test(code) ? listed(code) : invalid
    case 'CA':
      return /^[A-Z]{1,5}(?:[.-](?:[A-Z]|UN))?$/.test(code) ? listed(code) : invalid
    default:
      return invalid
  }
}

/** The one spelling of a symbol, for comparing and for keys. */
export const symbolKey = (raw: string): string => parseListing(raw).symbol
