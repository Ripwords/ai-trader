import { and, eq, sql } from 'drizzle-orm'
import { getDb } from '../../db/client'
import { agentRuns, agentMessages, agentDecisions } from '../../db/schema'
import type { AgentEvent } from '../../types/agents'
import { notifyRun } from '../lib/agents/run-signal'
import { appPublicUrl, enqueueNotificationSafely } from '../lib/notifications'
import { researchRunMessage } from '../lib/notifications-messages'
import { liveDebateDeps, proposeFromDecision, type DebateDecision } from '../lib/debate-proposals'

const QUEUE_CAP = 100

/** Who started the run. The chat waits on its own debates and pushes when the reply finishes, so those runs don't announce themselves. */
export type RunOrigin = 'chat' | 'research'

/** Events that change agent_runs.status or its terminal payload. Dropping
 *  one leaves the run "running" forever, which 409s every later run on the
 *  same symbol, so they bypass the queue cap. */
const TERMINAL_EVENTS = new Set(['run-end', 'error', 'final-state', 'decision'])

/**
 * Add one attempt's tokens and cost to the run. A resume reports only what it
 * spent itself, so writing it over the first attempt's figures would hide that
 * spend from the daily cost cap and from /usage.
 */
export async function addRunUsage(runId: string, usage: { tokens_in: number; tokens_out: number; cost_usd: number; plan_tokens_in?: number; plan_tokens_out?: number }): Promise<void> {
  await getDb()
    .update(agentRuns)
    .set({
      tokensIn: sql`coalesce(${agentRuns.tokensIn}, 0) + ${usage.tokens_in}`,
      tokensOut: sql`coalesce(${agentRuns.tokensOut}, 0) + ${usage.tokens_out}`,
      costUsd: sql`coalesce(${agentRuns.costUsd}, 0) + ${usage.cost_usd}`,
      // Tokens on a Claude or ChatGPT plan: shown on /usage, never priced.
      planTokensIn: sql`coalesce(${agentRuns.planTokensIn}, 0) + ${usage.plan_tokens_in ?? 0}`,
      planTokensOut: sql`coalesce(${agentRuns.planTokensOut}, 0) + ${usage.plan_tokens_out ?? 0}`,
    })
    .where(eq(agentRuns.id, runId))
}

/**
 * Settings → Trading → Debate proposals: queue an order for a buy or sell
 * decision. Fire and forget: it reads a price from the api, so it must not
 * hold up the run's own writes, and a failure only costs the proposal.
 */
function proposeOrder(decision: DebateDecision): void {
  void liveDebateDeps()
    .then(deps => proposeFromDecision(decision, deps))
    .catch((e: unknown) => console.warn('[agents-tee] debate proposal skipped:', e instanceof Error ? e.message : e))
}

export class AgentRunTee {
  private queue: AgentEvent[] = []
  private seq: number
  private drained: Promise<void> = Promise.resolve()
  private draining = false
  private errorMessage: string | null = null
  private ended = false

  private origin: RunOrigin

  /** `startSeq` continues a resumed run's timeline after its existing rows. */
  constructor(public runId: string, public userId: string, opts: { startSeq?: number; origin?: RunOrigin } = {}) {
    this.seq = opts.startSeq ?? 0
    this.origin = opts.origin ?? 'research'
  }

  push(ev: AgentEvent) {
    if (ev.type === 'heartbeat') return
    if (this.queue.length >= QUEUE_CAP && !TERMINAL_EVENTS.has(ev.type)) {
      console.warn('[agents-tee] queue overflow, dropping', ev.type)
      return
    }
    this.queue.push(ev)
    if (!this.draining) this.drained = this.drain()
  }

  /** Resolves once every pushed event has been written. */
  flush(): Promise<void> {
    return this.drained
  }

  /**
   * Readers treat a terminal status as "every row is written", so the status
   * lands only after the api's last row (run-end) or, when the stream ends
   * without one, here. `reason` becomes the error event of a stream that
   * ended with neither.
   */
  async end(reason: string): Promise<void> {
    await this.flush()
    if (this.ended) return
    if (this.errorMessage === null) {
      this.push({ type: 'error', message: reason })
      await this.flush()
    }
    await this.writeTerminal().catch((e: unknown) => {
      console.error('[agents-tee] status write failed', (e as Error)?.message)
    })
  }

  private async writeTerminal() {
    this.ended = true
    const msg = this.errorMessage
    // The api reports a cancelled task as this exact error.
    const status = msg === null ? 'complete' : msg === 'cancelled' ? 'cancelled' : 'failed'
    try {
      const finished = await getDb()
        .update(agentRuns)
        .set({ status, finishedAt: new Date(), error: msg })
        .where(and(eq(agentRuns.id, this.runId), eq(agentRuns.status, 'running')))
        .returning({ symbol: agentRuns.symbol })
      // Only the writer that flipped the status notifies, so a run is
      // announced once even when end() and run-end race.
      if (finished[0] && this.origin === 'research') await this.enqueueFinished(finished[0].symbol, status, msg)
    }
    finally {
      notifyRun(this.runId, { final: true })
    }
  }

  /** "Research finished" outbox row. Never throws into the tee. */
  private async enqueueFinished(symbol: string, status: 'complete' | 'failed' | 'cancelled', error: string | null) {
    try {
      const rows = await getDb()
        .select({ rating: agentDecisions.rating, confidence: agentDecisions.confidence, rationale: agentDecisions.rationale })
        .from(agentDecisions)
        .where(eq(agentDecisions.runId, this.runId))
        .limit(1)
      await enqueueNotificationSafely(researchRunMessage(
        { runId: this.runId, symbol, status, error, decision: rows[0] ?? null },
        appPublicUrl(),
      ))
    }
    catch (e: unknown) {
      console.error('[agents-tee] research notification failed', (e as Error)?.message)
    }
  }

  private async drain() {
    this.draining = true
    const db = getDb()
    try {
      while (this.queue.length) {
        const ev = this.queue.shift()!
        const s = this.seq++
        // The message row is the timeline; the status update is the run's
        // fate. A failed timeline insert must not skip the status update.
        try {
          await db.insert(agentMessages).values({
            runId: this.runId,
            seq: s,
            kind: ev.type,
            node: 'node' in ev ? (ev.node ?? null) : null,
            payload: ev as unknown as Record<string, unknown>,
          })
        } catch (e: unknown) {
          console.error('[agents-tee] message write failed', (e as Error)?.message)
        }
        notifyRun(this.runId)
        try {
          if (ev.type === 'decision') {
            const rows = await db
              .select()
              .from(agentRuns)
              .where(eq(agentRuns.id, this.runId))
              .limit(1)
            const run = rows[0]
            if (run) {
              const stored = await db.insert(agentDecisions).values({
                runId: this.runId,
                userId: this.userId,
                symbol: run.symbol,
                tradeDate: run.tradeDate,
                rating: ev.rating,
                confidence: ev.confidence,
                rationale: ev.rationale,
              }).returning({ id: agentDecisions.id })
              const decisionId = stored[0]?.id
              if (decisionId) {
                proposeOrder({ decisionId, symbol: run.symbol, rating: ev.rating, confidence: ev.confidence, rationale: ev.rationale })
              }
            }
          }
          if (ev.type === 'error') this.errorMessage ??= ev.message
          if (ev.type === 'run-end') {
            await addRunUsage(this.runId, ev)
            await this.writeTerminal()
          }
          if (ev.type === 'final-state') {
            // Persist the captured terminal AgentState (analyst reports,
            // debate histories, plans) as the run's audit record.
            await db
              .update(agentRuns)
              .set({ finalState: ev.state })
              .where(eq(agentRuns.id, this.runId))
          }
        } catch (e: unknown) {
          console.error('[agents-tee] status write failed', (e as Error)?.message)
        }
      }
    } finally {
      this.draining = false
    }
  }
}
