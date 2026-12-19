import { expect, it, vi } from 'vitest'
import { DEFAULT_BRIEF_SETTINGS } from '../../types/briefs'
import { createFakeDb } from './support/fake-db'
import { getBriefSettings, saveBriefSettings } from '../../server/lib/briefs/settings'

let fake = createFakeDb()
vi.mock('../../db/client', () => ({ getDb: () => fake.db }))

it('merges partial settings and restores defaults on corruption', async () => {
  fake = createFakeDb(() => [{ value: { enabled: false, kinds: { event: false } } }])
  expect(await getBriefSettings()).toEqual({
    ...DEFAULT_BRIEF_SETTINGS, enabled: false, kinds: { ...DEFAULT_BRIEF_SETTINGS.kinds, event: false },
  })
  fake = createFakeDb(() => [{ value: { morningTime: '25:00' } }])
  expect(await getBriefSettings()).toEqual(DEFAULT_BRIEF_SETTINGS)
  await saveBriefSettings(DEFAULT_BRIEF_SETTINGS)
  expect(fake.inserts).toEqual([{ table: 'app_settings', values: { key: 'briefs', value: DEFAULT_BRIEF_SETTINGS } }])
})
