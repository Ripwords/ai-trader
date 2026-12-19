import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_BRIEF_SETTINGS } from '../../types/briefs'
import { createFakeDb } from './support/fake-db'
import { getBriefSettings, saveBriefSettings } from '../../server/lib/briefs/settings'

let fake = createFakeDb()
vi.mock('../../db/client', () => ({ getDb: () => fake.db }))

afterEach(() => { vi.restoreAllMocks() })

it('uses defaults without a row and merges valid partial settings', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  fake = createFakeDb()
  expect(await getBriefSettings()).toEqual(DEFAULT_BRIEF_SETTINGS)
  fake = createFakeDb(() => [{ value: { enabled: false, kinds: { event: false } } }])
  expect(await getBriefSettings()).toEqual({
    ...DEFAULT_BRIEF_SETTINGS, enabled: false, kinds: { ...DEFAULT_BRIEF_SETTINGS.kinds, event: false },
  })
  expect(warn).not.toHaveBeenCalled()
  await saveBriefSettings(DEFAULT_BRIEF_SETTINGS)
  expect(fake.inserts).toEqual([{ table: 'app_settings', values: { key: 'briefs', value: DEFAULT_BRIEF_SETTINGS } }])
})

it('preserves valid preferences independently when sibling fields are corrupt', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  fake = createFakeDb(() => [{ value: {
    enabled: false, queueOrders: false, morningTime: '25:00', markets: ['HK'], kinds: { morning: 'yes', event: false },
  } }])
  expect(await getBriefSettings()).toEqual({
    ...DEFAULT_BRIEF_SETTINGS, enabled: false, queueOrders: false, markets: ['HK'],
    kinds: { ...DEFAULT_BRIEF_SETTINGS.kinds, event: false },
  })
  expect(warn).toHaveBeenCalledOnce()
})

it.each([
  { value: { kinds: 'invalid', enabled: false }, enabled: false, queueOrders: false },
  { value: null, enabled: false, queueOrders: false },
  { value: { morningTime: '25:00' }, enabled: false, queueOrders: false },
  { value: { enabled: 'yes', queueOrders: true }, enabled: false, queueOrders: true },
  { value: { enabled: true, queueOrders: 1 }, enabled: true, queueOrders: false },
])('fails closed for invalid switches in $value', async ({ value, enabled, queueOrders }) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  fake = createFakeDb(() => [{ value }])
  expect(await getBriefSettings()).toEqual({ ...DEFAULT_BRIEF_SETTINGS, enabled, queueOrders })
  expect(warn).toHaveBeenCalledOnce()
})
