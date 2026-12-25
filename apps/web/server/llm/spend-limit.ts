import type { LanguageModelV2, LanguageModelV2StreamPart, LanguageModelV2Usage } from '@ai-sdk/provider'
import type { AiSpendToday } from '../../types/ai-spending'
import { estimateCost } from '../lib/llm-cost'
import { FALLBACK_RATE } from '../lib/model-pricing'
import { AgentUnavailableError } from './runner-client'

/** What the owner reads when the daily limit stops a call. */
export function dailyLimitMessage(limitUsd: number): string {
  return limitUsd === 0
    ? 'AI calls billed to an API key are off, because the daily spending limit is $0. Change it under Settings → models.'
    : `Today's AI spending reached the daily limit of $${limitUsd.toFixed(2)}. It starts again at midnight, or raise the limit under Settings → models.`
}

/**
 * An API model that refuses to start a call once the day's spending is at the
 * limit. Usage is recorded when a request ends, so the steps this request has
 * already paid for are added until the recorded total has caught up with them.
 */
export function withSpendLimit(model: LanguageModelV2, spec: string, spendToday: () => Promise<AiSpendToday>): LanguageModelV2 {
  let recordedAtStart: number | null = null
  let ownUsd = 0
  const count = (usage: LanguageModelV2Usage) => {
    const input = usage.inputTokens ?? 0
    const output = usage.outputTokens ?? 0
    ownUsd += estimateCost(spec, input, output, { cachedInputTokens: usage.cachedInputTokens })
      ?? (input * FALLBACK_RATE.input_per_1m + output * FALLBACK_RATE.output_per_1m) / 1_000_000
  }
  const check = async () => {
    const { spentUsd, limitUsd } = await spendToday()
    recordedAtStart ??= spentUsd
    if (Math.max(spentUsd, recordedAtStart + ownUsd) >= limitUsd) {
      throw new AgentUnavailableError('budget', dailyLimitMessage(limitUsd))
    }
  }
  return {
    specificationVersion: 'v2',
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doGenerate: async (options) => {
      await check()
      const result = await model.doGenerate(options)
      count(result.usage)
      return result
    },
    doStream: async (options) => {
      await check()
      const result = await model.doStream(options)
      return {
        ...result,
        stream: result.stream.pipeThrough(new TransformStream<LanguageModelV2StreamPart, LanguageModelV2StreamPart>({
          transform(part, controller) {
            if (part.type === 'finish') count(part.usage)
            controller.enqueue(part)
          },
        })),
      }
    },
  }
}
