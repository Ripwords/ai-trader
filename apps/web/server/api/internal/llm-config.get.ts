import { eq } from 'drizzle-orm'
import { createError, defineEventHandler, getQuery } from 'h3'
import { getDb } from '../../../db/client'
import { agentRuns } from '../../../db/schema'
import type { Agent } from '../../../types/agent-config'
import { getAiSpendToday } from '../../lib/ai-spending'
import { ensureAgentsMigrated, getAgent, getJobAssignments } from '../../lib/agents'
import { getProviderConnection } from '../../lib/llm-providers'
import { dailyLimitMessage } from '../../llm/spend-limit'
import { requireInternalBearer } from './_guard'

function notConfigured(message = 'No agent is set up for the debate. Pick one in Settings → Models.') {
  return createError({ statusCode: 409, statusMessage: 'llm_not_configured', message, data: { code: 'llm_not_configured' } })
}

async function toWire(agent: Agent) {
  const common = {
    model_id: agent.modelId,
    agent_id: agent.id,
    name: agent.name,
    effort: agent.effort,
    instructions: agent.instructions,
    web_search: agent.webSearch,
  }
  if (agent.engine !== 'api') return { ...common, kind: agent.engine, api_key: null, base_url: null }
  const conn = agent.providerId ? await getProviderConnection(agent.providerId) : null
  if (!conn) throw notConfigured(`The provider for agent ${agent.name} no longer exists. Edit the agent in Settings.`)
  return { ...common, kind: conn.kind, api_key: conn.apiKey, base_url: conn.baseUrl }
}

/**
 * The debate's two agents: `chat` runs the deciding roles, `quick` the
 * analysts and debaters. With `?run=`, the first fetch pins them on the run
 * so a resume uses the agents the run started with, even after the jobs
 * change. Decrypted keys only travel between containers over the
 * bearer-guarded internal network.
 *
 * The api asks before every run, resume and backtest pair, so this is where
 * the daily spending limit stops a debate that would bill an API key.
 */
export default defineEventHandler(async (event) => {
  requireInternalBearer(event)
  const runId = String(getQuery(event).run ?? '')
  const db = getDb()
  const [run] = /^[0-9a-f-]{36}$/i.test(runId)
    ? await db.select({ agents: agentRuns.agents }).from(agentRuns).where(eq(agentRuns.id, runId)).limit(1)
    : []
  const pinned = run?.agents as { deep?: string; fast?: string } | null | undefined

  let jobs = await getJobAssignments()
  if (!jobs) {
    await ensureAgentsMigrated()
    jobs = await getJobAssignments()
  }
  const deepId = pinned?.deep ?? jobs?.debate_deep
  const fastId = pinned?.fast ?? jobs?.debate_fast
  if (!deepId || !fastId) throw notConfigured()
  const deep = await getAgent(deepId)
  const fast = await getAgent(fastId)
  if (!deep || !fast) {
    throw notConfigured(pinned
      ? 'An agent this debate started with was deleted, so it cannot resume. Start a new run.'
      : undefined)
  }
  if (deep.engine === 'api' || fast.engine === 'api') {
    const { spentUsd, limitUsd } = await getAiSpendToday()
    if (spentUsd >= limitUsd) {
      throw createError({ statusCode: 409, statusMessage: 'daily_limit_reached', message: dailyLimitMessage(limitUsd), data: { code: 'daily_limit_reached' } })
    }
  }
  if (run && !pinned) {
    await db.update(agentRuns).set({ agents: { deep: deep.id, fast: fast.id } }).where(eq(agentRuns.id, runId))
  }
  return { chat: await toWire(deep), quick: await toWire(fast) }
})
