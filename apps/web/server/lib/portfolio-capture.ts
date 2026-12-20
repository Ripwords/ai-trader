import { capturePortfolioSnapshot, type CaptureResult } from './portfolio-history'
import {
  captureInvestmentSnapshot, type InvestmentCaptureResult, type SnapshotSource,
} from './investment-history'

export interface CombinedCaptureResult extends CaptureResult {
  investments: InvestmentCaptureResult | null
  investmentsError: string | null
}

// Both callers can pass the daily row check before either finishes its live reads.
let autoInFlight: Promise<CombinedCaptureResult> | null = null

export function captureSnapshot(source: SnapshotSource): Promise<CombinedCaptureResult> {
  if (source === 'manual') return capture(source)
  autoInFlight ??= capture(source).finally(() => { autoInFlight = null })
  return autoInFlight
}

async function capture(source: SnapshotSource): Promise<CombinedCaptureResult> {
  let investments: InvestmentCaptureResult | null = null
  let investmentsError: string | null = null
  try {
    investments = await captureInvestmentSnapshot(source)
  } catch (err) {
    investmentsError = err instanceof Error ? err.message : String(err)
    console.warn('[capture-snapshot] investments layer not recorded:', investmentsError)
  }

  const netWorth = await capturePortfolioSnapshot(source)
  return { ...netWorth, investments, investmentsError }
}
