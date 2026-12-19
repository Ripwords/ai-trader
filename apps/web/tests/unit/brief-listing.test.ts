import { describe, expect, it } from 'vitest'
import { parseListing, symbolKey } from '../../server/lib/briefs/listing'

describe('parseListing', () => {
  it.each([
    ['HK.0700', 'HK.00700'], ['HK.00700', 'HK.00700'], ['0700.HK', 'HK.00700'], ['700.hk', 'HK.00700'],
    ['US.NVDA', 'US.NVDA'], ['nvda', 'US.NVDA'], ['US.BRK.B', 'US.BRK.B'], ['BRK-B', 'US.BRK.B'],
    ['1155.KL', 'MY.1155'], ['MY.0820EA', 'MY.0820EA'], ['D05.SI', 'SG.D05'], ['600519.SS', 'SH.600519'], ['7203.T', 'JP.7203'], ['T', 'US.T'],
  ])('%s is %s', (raw, symbol) => {
    expect(parseListing(raw)).toMatchObject({ kind: 'listed', symbol })
  })
  it('refuses a market prefix its code contradicts', () => {
    for (const raw of ['US.0700.HK', 'US.0700', 'HK.NVDA', 'MY.D05.SI']) expect(parseListing(raw).kind, raw).toBe('invalid')
  })
  it('keeps indexes, funds and tracker ids out of the tradable listings', () => {
    for (const raw of ['^HSI', 'GC=F', 'BTC-USD', 'GF_KWSP', 'HK.800000', 'US..SPX']) expect(parseListing(raw).kind, raw).toBe('other')
    expect(symbolKey('gf_kwsp')).toBe('GF_KWSP')
  })
  it('takes only ordinary security codes as listings, whatever prefix a future, a pair or an index is given', () => {
    for (const raw of ['US.GC=F', 'US.BTC-USD', '000300.SS', 'SH.000300', 'SZ.399001', 'US.AAPL261218C200000', 'MY.FCPO=F']) expect(parseListing(raw).kind, raw).not.toBe('listed')
    for (const raw of ['SH.510300', 'SZ.000001', 'SZ.159919', 'US.BF.B', 'US.A']) expect(parseListing(raw).kind, raw).toBe('listed')
  })
  it('limits codes to their exchange while keeping share classes, REITs and ETFs', () => {
    for (const raw of ['MY.BTC-USD', 'MY.AAPL', 'SG.BTC-USD', 'JP.AAPL', 'AU.BTC-USD', 'CA.BTC-USD']) expect(parseListing(raw).kind, raw).not.toBe('listed')
    for (const raw of ['MY.1155', 'MY.0820EA', 'MY.0800EA', 'SG.C38U', 'SG.ES3', 'JP.1306', 'JP.285A', 'US.BRK.B', 'CA.REI-UN', 'AU.BHP']) expect(parseListing(raw).kind, raw).toBe('listed')
  })
  it('knows a ticker written without its market', () => {
    expect(parseListing('SPY')).toMatchObject({ bare: true })
    expect(parseListing('US.SPY')).toMatchObject({ bare: false })
  })
})
