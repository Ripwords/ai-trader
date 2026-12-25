import { generateText } from 'ai'
import { defineEventHandler } from 'h3'
import { recordUsageSafely } from '../../../../lib/llm-cost'
import { tokenCounts } from '../../../../lib/token-counts'
import { resolveAgent } from '../../../../llm/model'
import { agentIdParam } from '../_id'

/** One short turn on the agent, its backup left out, to prove it can answer. */
export default defineEventHandler(async (event) => {
  const id = agentIdParam(event)
  const started = Date.now()
  try {
    const resolved = await resolveAgent('small', { agentId: id })
    const { text, usage } = await generateText({
      model: resolved.model,
      prompt: 'Reply with exactly the word: ready',
      abortSignal: AbortSignal.timeout(120_000),
    })
    await resolved.release()
    const { spec, billing } = resolved.answered()
    await recordUsageSafely({ source: 'agent-test', modelSpec: spec, billing, ...tokenCounts(usage), startedAt: new Date(started) })
    const viaBackup = resolved.backup.used ? ` (answered by its backup, ${resolved.backupAgent?.name})` : ''
    return { ok: true, message: `Replied "${text.trim().slice(0, 40)}" in ${((Date.now() - started) / 1000).toFixed(1)} s${viaBackup}.` }
  }
  catch (err) {
    const e = err as { message?: string; statusMessage?: string; data?: { message?: string } }
    return { ok: false, message: e.message || e.statusMessage || 'The test failed.' }
  }
})
