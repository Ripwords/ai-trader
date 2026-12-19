import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EvidenceBook, toBriefSource } from '../../server/lib/briefs/evidence'
import { liveEvidenceStore } from '../../server/lib/briefs/run'

let db: ReturnType<typeof drizzle>
vi.mock('../../db/client', () => ({ getDb: () => db }))
const url = process.env.BRIEFS_PG_URL

describe.skipIf(!url)('evidence store on Postgres', () => {
  const schema = 'evidence_' + randomUUID().replaceAll('-', '')
  let pool: Pool

  beforeAll(async () => {
    const connection = new URL(url!)
    connection.searchParams.set('options', `-c search_path=${schema}`)
    pool = new Pool({ connectionString: connection.toString(), max: 4 })
    await pool.query(`create schema "${schema}"`)
    for (const migration of readMigrationFiles({ migrationsFolder: 'db/migrations' })) {
      for (const statement of migration.sql) await pool.query(statement.replaceAll('"public".', `"${schema}".`))
    }
    db = drizzle(pool)
  }, 60_000)

  afterAll(async () => {
    await pool.query(`drop schema "${schema}" cascade`)
    await pool.end()
  })

  it('keeps the first sighting of a story and only moves the last one', async () => {
    const store = await liveEvidenceStore()
    const story = { kind: 'news' as const, title: 'Nvidia wins approval to resume chip sales', excerpt: 'x', symbols: ['US.NVDA'], publishedAt: '2026-12-18T10:00:00Z' }
    const copies = [{ ...story, url: 'https://a.com/1' }, { ...story, url: 'https://b.com/2' }]
    const early = new EvidenceBook({ store, now: new Date('2026-12-18T12:00:00Z'), cited: [] })
    await early.add(copies)
    const later = new EvidenceBook({ store, now: new Date('2026-12-18T23:00:00Z'), cited: early.items().map(toBriefSource) })
    const [again] = await later.add(copies)
    expect(later.noveltyUnknown).toBe(false)
    expect(again).toMatchObject({ firstSeenAt: '2026-12-18T12:00:00.000Z', reported: true, copies: 2 })
    const { rows } = await pool.query('select first_seen_at, last_seen_at, symbols from evidence')
    expect(rows).toEqual([{ first_seen_at: new Date('2026-12-18T12:00:00Z'), last_seen_at: new Date('2026-12-18T23:00:00Z'), symbols: ['US.NVDA'] }])
  })
})
