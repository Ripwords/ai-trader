import { expect, it } from 'vitest'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { adviceCalls, adviceGrades, briefs, evidence, orderProposals } from '../../db/schema'

it('deduplicates planned slots, evidence and grades and preserves calls when a proposal disappears', () => {
  expect(briefs.slotKey.isUnique).toBe(true)
  expect(briefs.status.default).toBe('pending')
  expect(briefs.claimGeneration.default).toBe(0)
  expect(evidence.fingerprint.isUnique).toBe(true)
  expect(getTableConfig(adviceCalls).foreignKeys.map(f => f.onDelete)).toEqual(['cascade', 'set null'])
  expect(getTableConfig(adviceGrades).primaryKeys[0]?.columns.map(c => c.name)).toEqual(['call_id', 'horizon'])
  expect(orderProposals.decisionReason.notNull).toBe(false)
})
