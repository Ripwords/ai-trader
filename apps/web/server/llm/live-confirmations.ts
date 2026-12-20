import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { getDb } from '../../db/client'
import { appSettings } from '../../db/schema'

// Saved messages can be retried indefinitely. Hash the message and phrase to fit the 64-character key.
function confirmationKey(key: string) {
  return 'live:' + createHash('sha256').update(key).digest('base64url')
}

export async function claimLiveConfirmation(key: string): Promise<boolean> {
  const rows = await getDb().insert(appSettings)
    .values({ key: confirmationKey(key), value: true })
    .onConflictDoNothing().returning({ key: appSettings.key })
  return rows.length === 1
}

export async function releaseLiveConfirmation(key: string) {
  await getDb().delete(appSettings).where(eq(appSettings.key, confirmationKey(key)))
}
