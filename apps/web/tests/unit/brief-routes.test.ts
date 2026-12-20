import type { H3Event } from 'h3'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BRIEF_SETTINGS } from '../../types/briefs'

const read = vi.hoisted(() => ({ listBriefPage: vi.fn(), getBriefDetail: vi.fn(), requestMorningBrief: vi.fn(), getScorecardView: vi.fn() }))
const settings = vi.hoisted(() => ({ getBriefSettings: vi.fn(), saveBriefSettings: vi.fn() }))
vi.mock('../../server/lib/briefs/read', () => read)
vi.mock('../../server/lib/briefs/settings', () => settings)
vi.mock('../../server/lib/notification-settings', () => ({ getNotificationSettings: async () => ({ timezone: 'Europe/London' }) }))

vi.stubGlobal('defineEventHandler', (fn: unknown) => fn)
vi.stubGlobal('getRouterParam', (e: { _id?: string }) => e._id)
vi.stubGlobal('createError', (o: object) => Object.assign(new Error('route'), o))
vi.stubGlobal('getValidatedQuery', async (e: { _query: unknown }, parse: (v: unknown) => unknown) => parse(e._query))
vi.stubGlobal('readValidatedBody', async (e: { _body: unknown }, parse: (v: unknown) => unknown) => parse(e._body))

type Handler = (e: H3Event) => Promise<unknown>
const list = (await import('../../server/api/briefs/index.get')).default as Handler
const one = (await import('../../server/api/briefs/[id].get')).default as Handler
const scorecard = (await import('../../server/api/briefs/scorecard.get')).default as Handler
const run = (await import('../../server/api/briefs/run.post')).default as Handler
const getSettings = (await import('../../server/api/settings/briefs.get')).default as Handler
const putSettings = (await import('../../server/api/settings/briefs.put')).default as Handler

const event = (over: { _id?: string, _query?: unknown, _body?: unknown } = {}) => ({ _query: {}, ...over }) as unknown as H3Event
const ID = '3f2a9c10-aaaa-4bbb-8ccc-1234567890ab'

beforeEach(() => {
  for (const fn of [...Object.values(read), ...Object.values(settings)]) fn.mockReset()
  settings.getBriefSettings.mockResolvedValue(DEFAULT_BRIEF_SETTINGS)
})

describe('GET /api/briefs', () => {
  it('returns the first page with the owner\'s timezone', async () => {
    read.listBriefPage.mockResolvedValue({ briefs: [], total: 0 })
    await expect(list(event())).resolves.toEqual({ briefs: [], total: 0, timezone: 'Europe/London' })
    expect(read.listBriefPage).toHaveBeenCalledWith(1, null)
  })

  it('reads page and kind, and refuses nonsense', async () => {
    await list(event({ _query: { page: '3', kind: 'event' } }))
    expect(read.listBriefPage).toHaveBeenCalledWith(3, 'event')
    for (const _query of [{ page: '0' }, { page: 'x' }, { kind: 'nope' }]) await expect(list(event({ _query }))).rejects.toThrow()
  })
})

describe('GET /api/briefs/:id', () => {
  it('marks only unclaimed briefs as paused when disabled', async () => {
    settings.getBriefSettings.mockResolvedValue({ ...DEFAULT_BRIEF_SETTINGS, enabled: false })
    read.getBriefDetail.mockResolvedValueOnce({ id: ID, status: 'pending' })
    await expect(one(event({ _id: ID }))).resolves.toMatchObject({ paused: true })
    read.getBriefDetail.mockResolvedValueOnce({ id: ID, status: 'checking' })
    await expect(one(event({ _id: ID }))).resolves.not.toMatchObject({ paused: true })
  })

  it('returns the brief, 404 for a missing one and 400 for a bad id', async () => {
    read.getBriefDetail.mockResolvedValueOnce({ id: ID })
    await expect(one(event({ _id: ID }))).resolves.toEqual({ id: ID, timezone: 'Europe/London' })
    read.getBriefDetail.mockResolvedValueOnce(null)
    await expect(one(event({ _id: ID }))).rejects.toMatchObject({ statusCode: 404 })
    await expect(one(event({ _id: 'x' }))).rejects.toMatchObject({ statusCode: 400 })
  })
})

it('GET /api/briefs/scorecard returns the view', async () => {
  read.getScorecardView.mockResolvedValue({ total: 2 })
  await expect(scorecard(event())).resolves.toEqual({ total: 2 })
})

describe('POST /api/briefs/run', () => {
  it('queues in the owner\'s timezone', async () => {
    read.requestMorningBrief.mockResolvedValue({ id: ID, added: true })
    await expect(run(event())).resolves.toEqual({ id: ID, added: true })
    expect(read.requestMorningBrief).toHaveBeenCalledWith('Europe/London')
  })

  it('refuses while briefs are off, because no tick would pick it up', async () => {
    settings.getBriefSettings.mockResolvedValue({ ...DEFAULT_BRIEF_SETTINGS, enabled: false })
    await expect(run(event())).rejects.toMatchObject({ statusCode: 409 })
    expect(read.requestMorningBrief).not.toHaveBeenCalled()
  })
})

describe('/api/settings/briefs', () => {
  it('returns the settings with the timezone they run in', async () => {
    await expect(getSettings(event())).resolves.toEqual({ settings: DEFAULT_BRIEF_SETTINGS, timezone: 'Europe/London' })
  })

  it('saves valid settings and nothing else', async () => {
    const next = { ...DEFAULT_BRIEF_SETTINGS, morningTime: '06:15', markets: ['US', 'HK'] }
    await expect(putSettings(event({ _body: next }))).resolves.toEqual({ settings: next })
    expect(settings.saveBriefSettings).toHaveBeenCalledWith(next)
    for (const bad of [{ ...next, morningTime: '25:00' }, { ...next, markets: [] }, { enabled: true }]) {
      await expect(putSettings(event({ _body: bad }))).rejects.toThrow()
    }
    expect(settings.saveBriefSettings).toHaveBeenCalledTimes(1)
  })
})
