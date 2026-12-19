import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { stubNitroCache } from '../fixtures/nitro-cache'

const send = vi.fn(async () => ({ results: [] }))
vi.mock('ofetch', () => ({ ofetch: () => send() }))

// Runs against a real, migrated Postgres. Point TEST_DATABASE_URL at a
// throwaway database.
const url = process.env.TEST_DATABASE_URL

describe.skipIf(!url)('news backup limit (TEST_DATABASE_URL)', () => {
  let backup: typeof import('../../server/lib/news-backup')['withNewsBackup']
  const clear = async () => {
    const { getDb } = await import('../../db/client')
    const { appSettings } = await import('../../db/schema')
    const { eq } = await import('drizzle-orm')
    await getDb().delete(appSettings).where(eq(appSettings.key, 'news_backup'))
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = url
    stubNitroCache()
    vi.stubEnv('BRAVE_API_KEY', '')
    vi.stubEnv('TAVILY_API_KEY', 'k')
    ;({ withNewsBackup: backup } = await import('../../server/lib/news-backup'))
    await clear()
  })
  afterAll(async () => {
    await clear()
    vi.unstubAllEnvs()
  })

  const outage = (query: string) => backup(Promise.resolve({ results: [], failed: true }), query, 'topic')

  it('lets 30 of 40 parallel searches through, then starts again the next Malaysia day', async () => {
    const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => outage(`q${i}`)))
    expect(answers.filter(a => !a.failed)).toHaveLength(30)
    expect(send).toHaveBeenCalledTimes(30)

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 86_400_000 })
    try {
      expect((await outage('tomorrow')).failed).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
