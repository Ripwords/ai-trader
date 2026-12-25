import { generateObject, NoObjectGeneratedError } from 'ai'
import { z } from 'zod'
import { resolveAgent } from '../llm/model'
import { recordUsageSafely } from './llm-cost'
import { getPrompt } from './prompts'
import { tokenCounts, type TokenCounts } from './token-counts'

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
    const startedAt = new Date()
    const record = async (usage: TokenCounts | undefined) => {
      if (!usage) return
      const { spec, billing } = resolved.answered()
      await recordUsageSafely({ source: 'contextual-news-angles', modelSpec: spec, billing, ...tokenCounts(usage), startedAt })
    }
    const { object, usage } = await generateObject({
      model: resolved.model,
      schema: AnglesSchema,
      system: await getPrompt('news.contextual_angles'),
      prompt: `Company: ${who}\nReturn Yahoo Finance peer symbols or short topics.`,
    }).catch(async (err: unknown) => {
      // An answer in the wrong shape was still billed.
      if (NoObjectGeneratedError.isInstance(err)) await record(err.usage)
      throw err
    })
    await record(usage)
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
