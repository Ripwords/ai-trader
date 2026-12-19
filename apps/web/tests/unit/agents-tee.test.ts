import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb } from './support/fake-db'

let fake = createFakeDb()
vi.mock('../../db/client', () => ({ getDb: () => fake.db }))
const proposer = vi.hoisted(() => ({ propose: vi.fn(async () => ({ created: true })) }))
vi.mock('../../server/lib/debate-proposals', () => ({
  proposeFromDecision: proposer.propose,
  liveDebateDeps: async () => ({}),
}))

const { AgentRunTee } = await import('../../server/utils/agents-tee')
const { runVersion, waitForRun } = await import('../../server/lib/agents/run-signal')

beforeEach(() => {
  fake = createFakeDb()
})

describe('AgentRunTee', () => {
  it('signals tailers after each row and after the terminal status', async () => {
    const tee = new AgentRunTee('run-sig', 'user-1')
    const before = runVersion('run-sig')
    tee.push({ type: 'node-start', node: 'market' })
    tee.push({ type: 'node-end', node: 'market', summary: '' })
    await tee.flush()
    expect(runVersion('run-sig')).toBe(before + 2)

    const woken = waitForRun('run-sig', runVersion('run-sig'), 10_000).then(() => true)
    await tee.end('stream ended')
    expect(await Promise.race([woken, new Promise(r => setTimeout(() => r(false), 200))])).toBe(true)
    expect(runVersion('run-sig')).toBe(0)
  })

  it('does not persist transport heartbeats', async () => {
    const tee = new AgentRunTee('run-1', 'user-1')
    tee.push({ type: 'node-start', node: 'market' })
    tee.push({ type: 'heartbeat' })
    tee.push({ type: 'node-end', node: 'market', summary: '' })
    await tee.flush()

    const rows = fake.inserts.filter(i => i.table === 'agent_messages')
    expect(rows.map(r => r.values.kind)).toEqual(['node-start', 'node-end'])
    expect(rows.map(r => r.values.seq)).toEqual([0, 1])
  })
  it("writes the terminal status once, after the api's trailing run-end row", async () => {
    const tee = new AgentRunTee('run-1', 'user-1')
    tee.push({ type: 'error', message: 'boom' })
    await tee.flush()
    // An error is not the end: run-end (tokens, cost) still follows it.
    expect(fake.updates.filter(u => u.set.status)).toEqual([])

    tee.push({ type: 'run-end', run_id: 'run-1', tokens_in: 3, tokens_out: 4, cost_usd: 0.5 })
    await tee.flush()

    // Added to the run's totals in SQL; agent-run-usage-db.test.ts checks the sums.
    const usage = fake.updates.find(u => 'costUsd' in u.set && 'tokensIn' in u.set)!
    expect(usage).toBeDefined()
    expect(usage.set.status).toBeUndefined()
    const terminal = fake.updates.filter(u => u.set.status)
    expect(terminal).toHaveLength(1)
    expect(terminal[0]!.set).toMatchObject({ status: 'failed', error: 'boom' })
    expect(terminal[0]!.where).toMatch(/"status" = \$\d/)
    expect(terminal[0]!.params).toContain('running')
    expect(fake.updates.indexOf(terminal[0]!)).toBeGreaterThan(fake.updates.indexOf(usage))
  })

  it('completes a run whose stream ended with run-end and no error', async () => {
    const tee = new AgentRunTee('run-1', 'user-1')
    tee.push({ type: 'run-end', run_id: 'run-1', tokens_in: 1, tokens_out: 1, cost_usd: 0 })
    await tee.end('unused')

    expect(fake.updates.filter(u => u.set.status).map(u => u.set)).toMatchObject([{ status: 'complete', error: null }])
  })

  it("records the api's cancelled error as a cancelled run", async () => {
    const tee = new AgentRunTee('run-1', 'user-1')
    tee.push({ type: 'error', message: 'cancelled' })
    tee.push({ type: 'run-end', run_id: 'run-1', tokens_in: 0, tokens_out: 0, cost_usd: 0 })
    await tee.flush()

    expect(fake.updates.filter(u => u.set.status).map(u => u.set.status)).toEqual(['cancelled'])
  })

  it('stores a decision with no judged confidence as null, not a made-up 50', async () => {
    fake = createFakeDb(table => table === 'agent_runs' ? [{ symbol: 'US.AAPL', tradeDate: '2026-10-06' }] : [])
    const tee = new AgentRunTee('run-1', 'user-1')
    tee.push({ type: 'decision', rating: 'hold', confidence: null, rationale: 'wait' })
    tee.push({ type: 'decision', rating: 'buy', confidence: 63, rationale: 'go' })
    await tee.flush()

    const decisions = fake.inserts.filter(i => i.table === 'agent_decisions').map(i => i.values.confidence)
    expect(decisions).toEqual([null, 63])
  })

  it('hands each stored decision to the debate proposer, with the stored row id', async () => {
    proposer.propose.mockClear()
    fake = createFakeDb(
      table => table === 'agent_runs' ? [{ symbol: 'US.AAPL', tradeDate: '2026-10-06' }] : [],
      { insertReturning: table => table === 'agent_decisions' ? [{ id: 'dec-1' }] : [] },
    )
    const tee = new AgentRunTee('run-1', 'user-1')
    tee.push({ type: 'decision', rating: 'buy', confidence: 63, rationale: 'go' })
    await tee.flush()
    await vi.waitFor(() => expect(proposer.propose).toHaveBeenCalledTimes(1))
    expect(proposer.propose).toHaveBeenCalledWith(
      { decisionId: 'dec-1', symbol: 'US.AAPL', rating: 'buy', confidence: 63, rationale: 'go' },
      expect.anything(),
    )
  })

  it('still finishes the run when the debate proposer fails', async () => {
    proposer.propose.mockClear()
    proposer.propose.mockRejectedValueOnce(new Error('api down'))
    fake = createFakeDb(
      table => table === 'agent_runs' ? [{ symbol: 'US.AAPL', tradeDate: '2026-10-06' }] : [],
      { insertReturning: table => table === 'agent_decisions' ? [{ id: 'dec-1' }] : [] },
    )
    const tee = new AgentRunTee('run-1', 'user-1')
    tee.push({ type: 'decision', rating: 'sell', confidence: null, rationale: 'exit' })
    tee.push({ type: 'run-end', run_id: 'run-1', tokens_in: 1, tokens_out: 1, cost_usd: 0 })
    await tee.end('unused')
    expect(fake.updates.filter(u => u.set.status).map(u => u.set.status)).toEqual(['complete'])
  })

  it('ends a stream that stopped after an error without run-end, keeping that error', async () => {
    const tee = new AgentRunTee('run-1', 'user-1')
    tee.push({ type: 'error', message: 'boom' })
    await tee.end('stream ended without terminal event')

    const kinds = fake.inserts.filter(i => i.table === 'agent_messages').map(i => i.values.kind)
    expect(kinds).toEqual(['error'])
    expect(fake.updates.filter(u => u.set.status).map(u => u.set)).toMatchObject([{ status: 'failed', error: 'boom' }])
  })
  it('enqueues one research-finished notification when it writes the terminal status', async () => {
    fake = createFakeDb(
      table => table === 'agent_decisions' ? [{ rating: 'BUY', confidence: 72, rationale: 'Strong quarter' }] : [],
      { updateReturning: u => u.set.status ? [{ id: 'run-1', symbol: 'US.AAPL', origin: 'research', status: u.set.status, error: u.set.error }] : [] },
    )
    const tee = new AgentRunTee('run-1', 'user-1')
    tee.push({ type: 'run-end', run_id: 'run-1', tokens_in: 1, tokens_out: 1, cost_usd: 0 })
    await tee.end('unused')

    const queued = fake.inserts.filter(i => i.table === 'notifications')
    expect(queued).toHaveLength(1)
    expect(queued[0]!.values).toMatchObject({ kind: 'research_run', dedupeKey: 'run:run-1', url: '/research/US.AAPL?run=run-1' })
    expect(String(queued[0]!.values.subject)).toContain('BUY')
  })

  it('enqueues nothing for a debate the chat started, whose reply notifies instead', async () => {
    fake = createFakeDb(
      () => [],
      { updateReturning: u => u.set.status ? [{ id: 'run-1', symbol: 'US.AAPL', origin: 'chat', status: u.set.status, error: u.set.error }] : [] },
    )
    const tee = new AgentRunTee('run-1', 'user-1')
    tee.push({ type: 'run-end', run_id: 'run-1', tokens_in: 1, tokens_out: 1, cost_usd: 0 })
    await tee.end('unused')

    expect(fake.updates.filter(u => u.set.status).map(u => u.set.status)).toEqual(['complete'])
    expect(fake.inserts.filter(i => i.table === 'notifications')).toEqual([])
  })

  it('enqueues nothing when another writer already finished the run', async () => {
    const tee = new AgentRunTee('run-1', 'user-1')
    tee.push({ type: 'run-end', run_id: 'run-1', tokens_in: 1, tokens_out: 1, cost_usd: 0 })
    await tee.end('unused')
    expect(fake.inserts.filter(i => i.table === 'notifications')).toEqual([])
  })
})

it('persists a resumed brief decision without proposing or notifying', async () => {
  proposer.propose.mockClear()
  const run = { symbol: 'US.AAPL', tradeDate: '2026-10-06', origin: 'brief' }
  fake = createFakeDb(() => [run], {
    insertReturning: table => table === 'agent_decisions' ? [{ id: 'dec-1' }] : [],
    updateReturning: u => u.set.status ? [run] : [],
  })
  const tee = new AgentRunTee('run-1', 'user-1', { startSeq: 5 })
  tee.push({ type: 'decision', rating: 'buy', confidence: 63, rationale: 'go' })
  tee.push({ type: 'run-end', run_id: 'run-1', tokens_in: 1, tokens_out: 1, cost_usd: 0 })
  await tee.end('unused')
  expect(fake.inserts.filter(i => i.table === 'agent_decisions')).toHaveLength(1)
  expect(fake.inserts.filter(i => i.table === 'notifications')).toEqual([])
  expect(proposer.propose).not.toHaveBeenCalled()
})
