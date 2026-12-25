import { isDeepseekPeak, MODEL_PRICING, type ModelRate } from './model-pricing'

export interface CostDetail {
  /** Moments the call was running. The peak rate applies if any is in peak hours, or if none is known. */
  times?: readonly Date[]
  /** How much of the input came from the provider's cache. Unknown counts as none. */
  cachedInputTokens?: number
}

export function estimateCost(modelSpec: string, inputTokens: number, outputTokens: number, { times = [], cachedInputTokens = 0 }: CostDetail = {}): number | null {
  const p: ModelRate | undefined = MODEL_PRICING[modelSpec as keyof typeof MODEL_PRICING]
  if (!p) return null
  const cached = Math.min(cachedInputTokens, inputTokens)
  const full = ((inputTokens - cached) * p.input_per_1m + cached * (p.cached_input_per_1m ?? p.input_per_1m) + outputTokens * p.output_per_1m) / 1_000_000
  const offPeak = p.deepseek_hours && times.length > 0 && !times.some(isDeepseekPeak)
  return offPeak ? full / 2 : full
}

export interface RecordUsageArgs {
  source: string
  /** 'plan' rows are counted, never priced. Defaults to 'api'. */
  billing?: 'api' | 'plan'
  modelSpec: string
  inputTokens: number
  outputTokens: number
  /** Part of `inputTokens`. */
  cachedInputTokens?: number
  /** When the call began. Without it, the call is priced at the peak rate. */
  startedAt?: Date
}

// Wrapper that swallows DB errors so usage tracking never breaks the actual LLM flow.
export async function recordUsageSafely(args: RecordUsageArgs): Promise<void> {
  try {
    const { getOwnerId, recordLlmUsage } = await import('../db/repo')
    const ownerId = await getOwnerId()
    const billing = args.billing ?? 'api'
    const cost = billing === 'plan' ? null : estimateCost(args.modelSpec, args.inputTokens, args.outputTokens, {
      cachedInputTokens: args.cachedInputTokens,
      times: args.startedAt ? [args.startedAt, new Date()] : [],
    })
    await recordLlmUsage(ownerId, {
      source: args.source,
      modelSpec: args.modelSpec,
      inputTokens: args.inputTokens,
      outputTokens: args.outputTokens,
      totalTokens: args.inputTokens + args.outputTokens,
      estimatedCostUsd: cost,
      billing,
    })
  } catch (err) {
    console.error('[llm-cost] record failed', err)
  }
}
