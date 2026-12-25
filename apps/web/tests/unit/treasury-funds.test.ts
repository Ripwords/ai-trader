import { expect, it } from 'vitest'
import { isTreasuryFund } from '../../server/lib/treasury-funds'

it('knows short-term US Treasury funds by either spelling of the ticker, and nothing else', () => {
  expect(['SGOV', 'US.SGOV', 'sgov', 'BIL', 'US.USFR'].every(isTreasuryFund)).toBe(true)
  // A listing on another market that shares the letters is a different instrument.
  expect(['HK.SGOV', 'SGOV.L', 'VOO', 'USD', ''].some(isTreasuryFund)).toBe(false)
})
