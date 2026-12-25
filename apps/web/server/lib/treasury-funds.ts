const TICKERS = new Set(['BIL', 'BILS', 'CLTL', 'GBIL', 'SGOV', 'SHV', 'TBIL', 'TFLO', 'USFR', 'VBIL', 'XBIL'])

/**
 * US Treasury bill and floating-rate Treasury funds. Their issuers class them
 * as fixed income (ultrashort bond), while Ghostfolio tags them as shares or
 * cash. Takes both `SGOV` and `US.SGOV`.
 */
export function isTreasuryFund(symbol: string): boolean {
  return TICKERS.has(symbol.trim().toUpperCase().replace(/^US\./, ''))
}
