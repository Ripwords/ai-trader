import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDbOptions } from './support/fake-db'

let fake = createFakeDb()
vi.mock('../../db/client', () => ({ getDb: () => fake.db }))
vi.mock('../../server/db/repo', () => ({ getOwnerId: async () => 'user-1' }))
vi.mock('../../server/lib/yahoo', () => ({
  resolveSymbol: vi.fn(async () => ({ status: 'resolved', symbol: 'US.NVDA', name: 'NVIDIA' })),
}))
const OWNER = { base_currency: 'MYR', position: { status: 'not_held' }, investable_total: 1, monthly_contribution: null, notes: [] }
vi.mock('../../server/lib/agents/owner-context', () => ({
  buildOwnerContext: vi.fn(async () => OWNER),
}))

const { startAgentRun } = await import('../../server/lib/agents/start-run')

const inserted = { id: 'run-new', symbol: 'US.NVDA' }

function setup(runningRows: unknown[], opts: FakeDbOptions = {}) {
  fake = createFakeDb(
    table => table === 'agent_runs' ? runningRows : [],
    { insertReturning: () => [inserted], ...opts },
  )
}

class UniqueViolation extends Error {
  code = '23505'
  constraint = 'agent_runs_one_running_per_symbol_uq'
}

beforeEach(() => {
  setup([])
})

describe('startAgentRun', () => {
  it('fails the inserted run when the agents service is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
    }))

    await expect(startAgentRun({ symbol: 'NVDA' })).rejects.toMatchObject({ statusCode: 502 })

    const failed = fake.updates.find(u => u.table === 'agent_runs' && u.set.status === 'failed')
    expect(failed?.set.error).toMatch(/unreachable/)
    expect(failed?.set.finishedAt).toBeInstanceOf(Date)
    expect(failed?.params).toContain('run-new')
  })

  it('sends the owner context to the agents service and keeps it on the run for a resume', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}\n')))

    await startAgentRun({ symbol: 'NVDA', origin: 'chat' })

    const [, init] = vi.mocked(fetch).mock.calls[0]!
    expect(JSON.parse(String(init?.body)).owner_context).toEqual(OWNER)
    const { buildOwnerContext } = await import('../../server/lib/agents/owner-context')
    expect(buildOwnerContext).toHaveBeenCalledWith('US.NVDA', 'user-1')
    const row = fake.inserts.find(i => i.table === 'agent_runs')
    expect(row?.values.origin).toBe('chat')
    expect((row?.values.config as { owner_context: unknown }).owner_context).toEqual(OWNER)
  })

  it('turns a concurrent start that loses the unique index race into a 409 naming the live run', async () => {
    let checks = 0
    fake = createFakeDb(
      // The pre-check sees nothing; the lookup after the violation finds the winner.
      table => table === 'agent_runs' ? (checks++ === 0 ? [] : [{ id: 'run-winner' }]) : [],
      { insertReturning: () => { throw Object.assign(new Error('insert failed'), { cause: new UniqueViolation('dup') }) } },
    )
    vi.stubGlobal('fetch', vi.fn())

    await expect(startAgentRun({ symbol: 'NVDA' })).rejects.toMatchObject({
      statusCode: 409,
      data: { run_id: 'run-winner' },
    })
    expect(fetch).not.toHaveBeenCalled()
  })
})

it('starts no debate for a brief behind another one, and does not offer the wrong run to attach to', async () => {
  let checks = 0
  fake = createFakeDb(table => table === 'agent_runs' && checks++ > 0 ? [{ id: 'other', symbol: 'US.AAPL', userId: 'user-1' }] : [])
  vi.stubGlobal('fetch', vi.fn())
  await expect(startAgentRun({ symbol: 'US.NVDA' }, vi.fn())).rejects.toMatchObject({ statusCode: 409, data: { run_id: null } })
  expect(fetch).not.toHaveBeenCalled()
})

it('links the run inside its insert transaction before opening the stream', async () => {
  const reserve = vi.fn(async () => { throw new Error('lost reservation') })
  vi.stubGlobal('fetch', vi.fn())
  await expect(startAgentRun({ symbol: 'US.NVDA' }, reserve)).rejects.toThrow('lost reservation')
  expect(reserve).toHaveBeenCalledWith(expect.anything(), 'run-new')
  expect(fake.inserts[0]?.values.origin).toBe('brief')
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  ['MY.1066', '1066.KL'], ['SG.D05', 'D05.SI'], ['JP.7203', '7203.T'],
  ['AU.BHP', 'BHP.AX'], ['CA.SHOP', 'SHOP.TO'], ['HK.00700', '0700.HK'],
])('admits %s for the same listing while keeping the resolved symbol', async (symbol, resolved) => {
  const { resolveSymbol } = await import('../../server/lib/yahoo')
  vi.mocked(resolveSymbol).mockResolvedValueOnce({ status: 'resolved', symbol: resolved, name: resolved, moomoo: null, yahoo: resolved, exchange: '', quoteType: 'EQUITY' })
  const reserve = vi.fn(async () => { throw new Error('reserved') })
  await expect(startAgentRun({ symbol }, reserve)).rejects.toThrow('reserved')
  expect(fake.inserts[0]?.values.symbol).toBe(resolved)
})

it('refuses a brief reservation for a different listing even if the resolved symbol is running', async () => {
  setup([{ id: 'other' }])
  await expect(startAgentRun({ symbol: 'CA.NVDA' }, vi.fn())).rejects.toMatchObject({ statusCode: 422 })
})
