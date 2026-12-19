import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { getDb } from '../../db/client'
import { appSettings } from '../../db/schema'
import { utcToZonedLocal } from '../../types/zoned-time'
import { parseWhen } from './briefs/evidence'
import type { Headlines } from './headlines'
import { searchInOrder } from './search'
import { within } from './within'

const DAILY_LIMIT = 30

// PostgreSQL checks the limit under the same row lock as the increment.
async function reserve(): Promise<boolean> {
  const day = utcToZonedLocal(new Date(), 'Asia/Kuala_Lumpur').slice(0, 10)
  const date = sql`${appSettings.value}->>'day'`
  const used = sql`(${appSettings.value}->>'used')::int`
  const rows = await getDb().insert(appSettings)
    .values({ key: 'news_backup', value: { day, used: 1 } })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: {
        value: sql`case when ${date} < ${day} then excluded.value
          else jsonb_set(${appSettings.value}, '{used}', to_jsonb(${used} + 1)) end`,
        updatedAt: new Date(),
      },
      setWhere: sql`${date} < ${day} or (${date} = ${day} and ${used} < ${DAILY_LIMIT})`,
    })
    .returning({ key: appSettings.key })
  return rows.length > 0
}

const backup = defineCachedFunction(async (query: string, deadline: number) => {
  if (!process.env.BRAVE_API_KEY?.trim() && !process.env.TAVILY_API_KEY?.trim()) throw new Error('News backup unavailable')
  if (Date.now() >= deadline || !await reserve()) throw new Error('Daily news backup limit reached')
  const results = await searchInOrder(['brave', 'tavily'], query, 20, deadline)
  const now = new Date()
  return results.map(item => ({ ...item, published_date: parseWhen(item.published_date, now) ?? undefined }))
}, {
  name: 'news-backup',
  getKey: (query: string) => createHash('sha256').update(query).digest('hex'),
  maxAge: 15 * 60,
  swr: false,
})

export async function withNewsBackup(
  primary: Promise<Headlines>, query: string, kind: 'stock' | 'topic', ms = 22_000,
): Promise<Headlines> {
  const deadline = Date.now() + ms
  const answer = await within(primary, ms - 2_000, { results: [], failed: true })
  if (!answer.failed && (kind !== 'stock' || answer.results.length)) return answer
  const remaining = deadline - Date.now()
  const extra = remaining > 0 ? await within(backup(query, deadline), remaining, null) : null
  if (!extra) return { results: answer.results, failed: true }
  return { results: [...answer.results, ...extra], failed: false }
}
