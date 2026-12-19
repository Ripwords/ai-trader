import { generateObject } from 'ai'
import { z } from 'zod'
import { resolveAgent } from '../llm/model'
import { recordUsageSafely } from './llm-cost'
import { getPrompt } from './prompts'

export interface DeriveAnglesArgs {
  symbol: string
  companyName?: string
  sector?: string
}

const AnglesSchema = z.object({
  queries: z.array(z.string()).max(4),
})

export interface DeriveAnglesResult {
  queries: string[]
  failed: boolean
}

async function deriveAnglesUncached(args: DeriveAnglesArgs): Promise<DeriveAnglesResult> {
  const who = [args.companyName, `(${args.symbol})`, args.sector ? `sector: ${args.sector}` : '']
    .filter(Boolean)
    .join(' ')
  try {
    const resolved = await resolveAgent('small')
    const { object, usage } = await generateObject({
      model: resolved.model,
      schema: AnglesSchema,
      system: await getPrompt('news.contextual_angles'),
      prompt: `Company: ${who}\nReturn Yahoo Finance peer symbols or short topics.`,
    })
    if (usage) {
      await recordUsageSafely({
        source: 'contextual-news-angles',
        modelSpec: resolved.answered().spec,
        billing: resolved.answered().billing,
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
      })
    }
    return {
      queries: object.queries
        .map(q => q.trim().split(/\s+/).slice(0, 3).join(' '))
        .filter(q => q.length > 0)
        .slice(0, 4),
      failed: false,
    }
  } catch {
    return { queries: [], failed: true }
  }
}

// The angles for a company barely move day to day, and each derivation is an
// LLM call. A failed derivation is not stored, so the next call retries.
export const deriveAngles = defineCachedFunction(deriveAnglesUncached, {
  name: 'contextual-news-angles-yahoo',
  maxAge: 24 * 60 * 60,
  validate: entry => entry.value !== undefined && !entry.value.failed,
}) as typeof deriveAnglesUncached
