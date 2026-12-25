/** What a model call reports. A provider leaves out what it does not know. */
export interface TokenCounts { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number }

/** The counts as usage is recorded. */
export function tokenCounts({ inputTokens = 0, outputTokens = 0, cachedInputTokens }: TokenCounts) {
  return { inputTokens, outputTokens, cachedInputTokens }
}

/** Adds up the steps of one answer, so that what finished is known however the answer ends. */
export function tokenSum() {
  const total = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
  return {
    total,
    add(usage: TokenCounts) {
      total.inputTokens += usage.inputTokens ?? 0
      total.outputTokens += usage.outputTokens ?? 0
      total.cachedInputTokens += usage.cachedInputTokens ?? 0
    },
  }
}
