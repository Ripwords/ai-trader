import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'

let _pool: Pool | undefined
let _db: ReturnType<typeof drizzle> | undefined

export function getDb() {
  if (!_db) {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error('DATABASE_URL is required')
    // Without limits a call that never returns (pool exhausted, a half-open
    // socket after Postgres restarts) blocked its caller for good. The
    // notification sender joins one shared drain, so one such call stopped
    // all sending until the container restarted.
    _pool = new Pool({
      connectionString: url,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 60_000,
      query_timeout: 65_000,
      keepAlive: true,
      // Longer than the gap between the minute tasks, so they and the next page reuse a connection.
      // The default 10 s meant a new Postgres backend for almost every tick and visit.
      idleTimeoutMillis: 90_000,
    })
    // Emitted when a connection drops while idle, e.g. Postgres restarts. The pool replaces it.
    _pool.on('error', err => console.error('[db] idle connection lost:', err.message))
    _db = drizzle(_pool)
  }
  return _db
}
