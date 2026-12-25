/**
 * USD per 1M tokens, keyed by the `<provider kind>/<model-id>` spec of the selected model.
 *
 * Hardcoded mirror of apps/api/app/services/agents/pricing.py MODELS. Keep the
 * two in sync manually until the /internal/pricing route becomes a live fetch.
 *
 * This is the single table behind both the cost estimator (lib/llm-cost.ts) and
 * the /internal/pricing mirror the TradingAgents cost-cap layer reads. They used
 * to keep separate copies, which drifted: the estimator was missing
 * deepseek-v4-pro entirely — costing every turn on it at $0 — and carried a
 * v4-flash rate that matched neither the Python table nor DeepSeek's list price.
 *
 * DeepSeek charges half off peak, and far less for input it has cached. The
 * mirrored input and output rates are the peak cache-miss ones, because the cost
 * cap that reads them should overcount. `cached_input_per_1m` and
 * `deepseek_hours` are used only here, by the estimator, when the caller knows
 * the time and the cached count. Rates read from
 * https://api-docs.deepseek.com/quick_start/pricing on 2026-12-25. The retired
 * deepseek-v4-flash name is served and billed as deepseek-flash.
 *
 * DeepSeek's deepseek-chat / deepseek-reasoner aliases are deprecated and out of
 * `GET /models`, but still resolve server-side, so their rates stay listed:
 * usage recorded under an old spec should not silently price at zero.
 */
export interface ModelRate {
  input_per_1m: number
  output_per_1m: number
  /** Input read from the provider's cache. Without it, cached input costs the full rate. */
  cached_input_per_1m?: number
  /** Every rate halves outside DeepSeek's peak hours. */
  deepseek_hours?: true
}

/**
 * DeepSeek's peak hours: 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday.
 * Chinese public holidays are off peak too, but are not known here, so a call on
 * one is overcounted.
 */
export function isDeepseekPeak(at: Date): boolean {
  const day = at.getUTCDay()
  const hour = at.getUTCHours()
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10))
}

/** Charged against the daily limit for a model missing below. High on purpose: an unknown model must not slip past it. */
export const FALLBACK_RATE: ModelRate = { input_per_1m: 15, output_per_1m: 75 }

export const MODEL_PRICING = {
  'anthropic/claude-sonnet-4-6':         { input_per_1m: 3.00,  output_per_1m: 15.00 },
  'anthropic/claude-opus-4-7':           { input_per_1m: 15.00, output_per_1m: 75.00 },
  'anthropic/claude-haiku-4-5-20251001': { input_per_1m: 1.00,  output_per_1m: 5.00 },
  'openai/gpt-4o':                       { input_per_1m: 2.50,  output_per_1m: 10.00 },
  'openai/gpt-4o-mini':                  { input_per_1m: 0.15,  output_per_1m: 0.60 },
  'google/gemini-2.5-pro':               { input_per_1m: 1.25,  output_per_1m: 5.00 },
  'google/gemini-2.5-flash':             { input_per_1m: 0.075, output_per_1m: 0.30 },
  'deepseek/deepseek-v4-pro':            { input_per_1m: 1.32,  output_per_1m: 3.96, cached_input_per_1m: 0.044, deepseek_hours: true },
  'deepseek/deepseek-flash':             { input_per_1m: 0.30,  output_per_1m: 1.20, cached_input_per_1m: 0.006, deepseek_hours: true },
  'deepseek/deepseek-v4-flash':          { input_per_1m: 0.30,  output_per_1m: 1.20, cached_input_per_1m: 0.006, deepseek_hours: true },
  'deepseek/deepseek-chat':              { input_per_1m: 0.07,  output_per_1m: 0.28 },
  'deepseek/deepseek-reasoner':          { input_per_1m: 0.55,  output_per_1m: 2.20 },
} as const satisfies Record<string, ModelRate>
