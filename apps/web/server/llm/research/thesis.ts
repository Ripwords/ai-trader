import { and, desc, eq, ne } from 'drizzle-orm'
import { getDb } from '../../../db/client'
import { agentRuns, agentDecisions } from '../../../db/schema'

export interface ThesisRun { runId: string; status: string; rating: string | null; confidence: number | null; finishedAt: string | null }
export interface ThesisSummary {
  symbol: string
  latest: ThesisRun | null
  history: ThesisRun[]
  confidenceTrend: 'up' | 'down' | 'flat' | 'n/a'
  staleness: 'fresh' | 'stale' | 'none'
}

const STALE_DAYS = 21

/** Pure summary from newest-first runs. */
export function summarizeThesis(symbol: string, runs: ThesisRun[], now: number): ThesisSummary {
  const completed = runs.filter(r => r.status === 'complete')
  const latest = completed[0]
  if (!latest) {
    return { symbol, latest: null, history: runs, confidenceTrend: 'n/a', staleness: 'none' }
  }
  const withConf = completed.filter(r => r.confidence != null)
  let confidenceTrend: ThesisSummary['confidenceTrend'] = 'n/a'
  if (withConf.length >= 2) {
    const diff = (withConf[0]!.confidence ?? 0) - (withConf[1]!.confidence ?? 0)
    confidenceTrend = diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat'
  }
  let staleness: ThesisSummary['staleness'] = 'none'
  if (latest.finishedAt) {
    const ageDays = (now - Date.parse(latest.finishedAt)) / 86_400_000
    staleness = ageDays > STALE_DAYS ? 'stale' : 'fresh'
  }
  return { symbol, latest, history: runs, confidenceTrend, staleness }
}

export async function buildThesisSummary(userId: string, symbol: string): Promise<ThesisSummary> {
  const db = getDb()
  const rows = await db
    .select({
      runId: agentRuns.id, status: agentRuns.status, finishedAt: agentRuns.finishedAt,
      rating: agentDecisions.rating, confidence: agentDecisions.confidence,
    })
    .from(agentRuns)
    .leftJoin(agentDecisions, eq(agentDecisions.runId, agentRuns.id))
    .where(and(eq(agentRuns.userId, userId), eq(agentRuns.symbol, symbol), ne(agentRuns.status, 'running')))
    .orderBy(desc(agentRuns.startedAt))
    .limit(20)

  const runs: ThesisRun[] = rows.map(r => ({
    ...r, finishedAt: r.finishedAt?.toISOString() ?? null,
  }))

  return summarizeThesis(symbol, runs, Date.now())
}
