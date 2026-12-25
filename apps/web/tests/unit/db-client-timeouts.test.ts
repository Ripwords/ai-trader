import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const Pool = vi.fn()
const pool = new EventEmitter()
vi.mock('pg', () => ({ Pool: class { constructor(opts: unknown) { Pool(opts); return pool } } }))
vi.mock('drizzle-orm/node-postgres', () => ({ drizzle: () => ({}) }))

beforeEach(() => {
  vi.resetModules()
  Pool.mockClear()
  pool.removeAllListeners()
  process.env.DATABASE_URL = 'postgres://u:p@localhost:5432/db'
})

describe('getDb pool', () => {
  it('bounds connecting and every query, so one hung call cannot stall the notification sender for good', async () => {
    const { getDb } = await import('../../db/client')
    getDb()
    const opts = Pool.mock.calls[0]![0] as Record<string, unknown>
    expect(opts.connectionTimeoutMillis).toBeGreaterThan(0)
    expect(opts.query_timeout).toBeGreaterThan(0)
    expect(opts.statement_timeout).toBeGreaterThan(0)
    expect(opts.keepAlive).toBe(true)
  })
  it('keeps a connection warm between the minute tasks instead of reconnecting on every tick', async () => {
    const { getDb } = await import('../../db/client')
    getDb()
    const opts = Pool.mock.calls[0]![0] as { idleTimeoutMillis: number }
    expect(opts.idleTimeoutMillis).toBeGreaterThan(60_000)
  })

  it('logs a connection that drops while idle, which would otherwise be an uncaught exception', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { getDb } = await import('../../db/client')
    getDb()
    expect(() => pool.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow()
    expect(log).toHaveBeenCalledWith(expect.any(String), 'terminating connection due to administrator command')
    log.mockRestore()
  })
})
