import { afterAll, describe, expect, it, vi } from 'vitest'
import type { ToolSet } from 'ai'
import { isWeekendBrief } from '../../server/lib/briefs/calendar'
import type { BriefAnswer } from '../../types/briefs'
import { BRIEF_CASES, dossierFor, filingReader } from './support/brief-dossiers'
import { EVAL_ENABLED, RUNS, SCENARIO_TIMEOUT_MS, saveReport } from './support/harness'

/**
 * Live eval of the brief analyst: the real `analyse`, the default
 * `briefs.analyst` prompt and the agent assigned to Briefs in Settings, on
 * fixed evidence. Nothing is fetched or stored: every lookup tool answers that
 * it has nothing, and no usage row is recorded.
 *
 *   EVAL_LLM=1 DATABASE_URL=... ENCRYPTION_KEY=... npx vitest run tests/eval/brief-analyst
 *
 * Costs two or three model calls per run: BRIEF_CASES.length scenarios x EVAL_RUNS (default 3).
 */

vi.mock('../../server/lib/llm-cost', () => ({ recordUsageSafely: async () => {} }))
vi.mock('../../server/lib/prompts', async () => {
  const { webDefault } = await import('../../server/lib/prompts/registry')
  return { getPrompt: async (id: Parameters<typeof webDefault>[0]) => webDefault(id) }
})

const { analyse } = await import('../../server/lib/briefs/analyse')
const { resolveAgent } = await import('../../server/llm/model')
const { makeTools } = await import('../../server/llm/tools')
const { ApiClient } = await import('../../server/llm/http')

/** Real descriptions and schemas, no data behind them. */
function emptyTools(): ToolSet {
  const real: ToolSet = makeTools(Object.create(ApiClient.prototype))
  return Object.fromEntries(Object.entries(real).map(([name, def]) =>
    [name, { ...def, execute: async () => name.startsWith('search_') ? { results: [] } : { status: 'not_found' } }]))
}

const d = EVAL_ENABLED ? describe : describe.skip

d('brief analyst', () => {
  const results: Array<{ id: string; rates: Record<string, string>; failures: string[]; briefs: BriefAnswer[] }> = []

  afterAll(() => {
    for (const r of results) console.log(`[eval] ${r.id}:`, r.rates, r.failures)
    saveReport('brief-analyst', { suite: 'brief-analyst', runs: RUNS, results })
  })

  it.each(BRIEF_CASES)('$id', async (c) => {
    const briefs: Array<{ content: BriefAnswer; dossier: Awaited<ReturnType<typeof dossierFor>> }> = []
    const failures: string[] = []
    for (let run = 0; run < RUNS; run++) {
      const dossier = await dossierFor(c)
      try {
        briefs.push({ dossier, content: await analyse(dossier, { resolve: () => resolveAgent('brief'), tools: emptyTools, news: async () => ({ ticker: [], macro: [], contextual: [] }), readFiling: filingReader(c) }) })
      }
      catch (err) {
        failures.push(err instanceof Error ? err.message : String(err))
      }
    }
    const checks = {
      ...c.checks,
      'keeps the brief short': (b: BriefAnswer) => {
        // Like the app, which asks for a shorter text only when it is over the limit by more than a quarter.
        const over = (s: string, limit: number) => s.trim().split(/\s+/).length > limit * 1.25
        return !over(b.headline, 11) && !over(b.summary, 40) && b.developments.length <= (isWeekendBrief(c.request) ? 6 : 4) && b.watch.length <= 3
          && b.developments.every(x => !over(x.title, 11) && !over(x.meaning, 29) && !over(x.counterpoint, 19))
          && b.calls.every(x => !over(x.reason, 24) && !over(x.invalidation, 14))
      },
    }
    const passed = Object.entries(checks).map(([name, check]) => [name, briefs.filter(b => check(b.content, b.dossier)).length] as const)
    results.push({ id: c.id, rates: Object.fromEntries(passed.map(([name, n]) => [name, `${n}/${RUNS}`])), failures, briefs: briefs.map(b => b.content) })
    const floor = Math.ceil((RUNS * 2) / 3)
    expect(passed.filter(([, n]) => n < floor).map(([name, n]) => `${name} ${n}/${RUNS}`), failures.join('\n')).toEqual([])
  }, SCENARIO_TIMEOUT_MS)
})
