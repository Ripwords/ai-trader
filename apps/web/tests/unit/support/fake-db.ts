import type { SQL } from 'drizzle-orm'
import { getTableName, type Table } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

const dialect = new PgDialect()

export interface RecordedInsert { table: string; values: Record<string, unknown> }
export interface RecordedUpdate { table: string; set: Record<string, unknown>; where: string; params: unknown[] }

export interface FakeDbOptions {
  /** Rows an `insert(...).values(...).returning()` resolves to; may throw to simulate a constraint violation. */
  insertReturning?: (table: string, values: Record<string, unknown>) => unknown[]
  /** Rows an `update(...).set(...).where(...).returning()` resolves to. */
  updateReturning?: (update: RecordedUpdate) => unknown[]
}

/** A promise that also offers drizzle's `.returning()` and `.onConflict*()`. */
interface Returnable {
  then<R>(resolve: (v: undefined) => R, reject?: (e: unknown) => R): Promise<R>
  returning(): Promise<unknown[]>
  onConflictDoNothing(): Returnable
  onConflictDoUpdate(): Returnable
}
function returnable(run: () => unknown[]): Returnable {
  const r: Returnable = {
    then<R>(resolve: (v: undefined) => R, reject?: (e: unknown) => R) {
      return Promise.resolve().then(() => { run() }).then(() => resolve(undefined), reject)
    },
    returning() { return Promise.resolve().then(run) },
    onConflictDoNothing() { return r },
    onConflictDoUpdate() { return r },
  }
  return r
}

/** Records drizzle writes; `selectRows` answers every select chain. */
export function createFakeDb(selectRows: (table: string, fields?: object) => unknown[] = () => [], opts: FakeDbOptions = {}) {
  const inserts: RecordedInsert[] = []
  const updates: RecordedUpdate[] = []

  function selectChain(fields?: object) {
    let table = ''
    const chain = {
      from(t: Table) { table = getTableName(t); return chain },
      leftJoin() { return chain },
      where() { return chain },
      orderBy() { return chain },
      limit() { return chain },
      for() { return chain },
      then<R>(resolve: (rows: unknown[]) => R) { return Promise.resolve(selectRows(table, fields)).then(resolve) },
    }
    return chain
  }

  const base = {
    execute: async () => [],
    insert(t: Table) {
      return {
        values(values: Record<string, unknown>) {
          const table = getTableName(t)
          inserts.push({ table, values })
          return returnable(() => opts.insertReturning?.(table, values) ?? [])
        },
      }
    },
    update(t: Table) {
      return {
        set(set: Record<string, unknown>) {
          return {
            where(w: SQL) {
              const q = dialect.sqlToQuery(w)
              const recorded = { table: getTableName(t), set, where: q.sql, params: q.params }
              updates.push(recorded)
              return returnable(() => opts.updateReturning?.(recorded) ?? [])
            },
          }
        },
      }
    },
    select(fields?: object) { return selectChain(fields) },
  }
  // Runs the callback against the same recorder; no rollback.
  const db = Object.assign(base, { transaction: <T>(fn: (tx: typeof base) => Promise<T>): Promise<T> => fn(base) })
  return { db, inserts, updates }
}
