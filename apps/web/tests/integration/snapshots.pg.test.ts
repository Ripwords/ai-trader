import { randomUUID } from 'node:crypto'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { investmentSnapshots, portfolioSnapshots } from '../../db/schema'
import { captureInvestmentSnapshot } from '../../server/lib/investment-history'
import { capturePortfolioSnapshot } from '../../server/lib/portfolio-history'

let db: ReturnType<typeof drizzle>
/** Holds every live read until the test lets them all go. */
const gate = vi.hoisted(() => ({ reads: 0, open: Promise.resolve() }))
async function read<T>(value: T): Promise<T> {
  gate.reads++
  await gate.open
  return value
}
vi.mock('../../db/client', () => ({ getDb: () => db }))
vi.mock('../../server/lib/holdings', () => ({
  getFullPortfolio: () => read({ ghostfolio_status: 'ok', net_worth_total: 50, positions: [], accounts: [] }),
}))
vi.mock('../../server/lib/investment-portfolio', () => ({
  getInvestmentPortfolio: () => read({
    status: 'ok', reporting_currency: 'MYR', total_market_value_reporting: 50, total_cost_basis_reporting: 40,
    total_unrealized_pl_reporting: 10, total_day_change_reporting: null, total_day_change_pct: null,
    by_currency: [], positions: [], accounts: [], unread_accounts: [],
  }),
}))

const url = process.env.BRIEFS_PG_URL

describe.skipIf(!url)('daily snapshots on Postgres', () => {
  const schema = 'snapshots_' + randomUUID().replaceAll('-', '')
  let pool: Pool

  beforeAll(async () => {
    const connection = new URL(url!)
    connection.searchParams.set('options', `-c search_path=${schema}`)
    pool = new Pool({ connectionString: connection.toString(), max: 10 })
    await pool.query(`create schema "${schema}"`)
    const migrations = readMigrationFiles({ migrationsFolder: 'db/migrations' })
    for (const [i, migration] of migrations.entries()) {
      // What two captures in the same second left behind before the rule existed.
      if (i === 17) await pool.query(`insert into portfolio_snapshots (captured_at, net_worth, cash, positions_value)
        values ('2026-10-06 06:14:35.1Z', 1, 0, 1), ('2026-10-06 06:14:35.2Z', 2, 0, 2), ('2026-10-07 00:00Z', 3, 0, 3)`)
      for (const statement of migration.sql) await pool.query(statement.replaceAll('"public".', `"${schema}".`))
    }
    db = drizzle(pool)
  }, 60_000)

  afterAll(async () => {
    try {
      await pool.query(`drop schema if exists "${schema}" cascade`)
    } finally {
      await pool.end()
    }
  })

  it('keeps every old row when the rule is added, leaving one automatic row a day', async () => {
    const rows = await db.select().from(portfolioSnapshots).orderBy(portfolioSnapshots.capturedAt)
    expect(rows.map(r => [Number(r.netWorth), r.source])).toEqual([[1, 'auto'], [2, 'manual'], [3, 'auto']])
  })

  describe.each([
    ['net worth', portfolioSnapshots, capturePortfolioSnapshot], ['investments', investmentSnapshots, captureInvestmentSnapshot],
  ] as const)('%s', (_name, table, capture) => {
    beforeEach(async () => { await db.delete(table) })

    it('records one automatic row a day however many captures race, and every manual one', async () => {
      const held = Promise.withResolvers<void>()
      Object.assign(gate, { reads: 0, open: held.promise })
      const racing = []
      for (let i = 1; i <= 6; i++) {
        racing.push(capture('auto'))
        await vi.waitFor(() => expect(gate.reads).toBe(i))
      }
      held.resolve()
      const results = await Promise.all(racing)
      const rows = await db.select().from(table)
      expect(rows).toHaveLength(1)
      expect(results.map(r => r.id)).toEqual(results.map(() => rows[0]!.id))
      expect(results.filter(r => !r.skipped)).toHaveLength(1)
      await capture('manual')
      await capture('manual')
      expect(await db.select().from(table)).toHaveLength(3)
    })
  })
})
