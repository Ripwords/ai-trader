import type { H3Event } from 'h3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const searchMock = vi.fn()
vi.mock('../../server/lib/contextual-news', () => ({
  getMacroNews: searchMock,
}))

type Handler = (event: H3Event) => unknown
let handler: Handler
beforeEach(async () => {
  vi.resetModules()
  searchMock.mockReset()
  process.env.INTERNAL_BEARER = 'test-bearer-0123456789abcdef0123456789'
  const mod = await import('../../server/api/internal/news/global.get')
  handler = mod.default as Handler
})

function makeEvent(headers: Record<string, string>, query: Record<string, string>): H3Event {
  const search = new URLSearchParams(query).toString()
  const path = search ? `/?${search}` : '/'
  return { node: { req: { headers } }, context: {}, path } as unknown as H3Event
}

describe('/internal/news/global', () => {
  it('rejects without bearer', async () => {
    await expect(handler(makeEvent({}, {}))).rejects.toMatchObject({ statusCode: 401 })
  })

  it('uses default macro query when none given', async () => {
    searchMock.mockResolvedValueOnce({ failed: false, results: [] })
    const event = makeEvent({ authorization: 'Bearer test-bearer-0123456789abcdef0123456789' }, {})
    const result = (await handler(event)) as { query: string; results: unknown[] }
    expect(result.query).toBe('global macroeconomic news')
    expect(searchMock).toHaveBeenCalledWith('US', 10)
  })

  it('echoes a long query but uses capped US market news and reports a gap', async () => {
    const query = 'all global macroeconomic news about rising interest rates'
    searchMock.mockResolvedValueOnce({ failed: false, partial: true, results: [{ title: 'A' }, { title: 'B' }] })
    const event = makeEvent({ authorization: 'Bearer test-bearer-0123456789abcdef0123456789' }, { query, max_results: '1' })
    expect(await handler(event)).toEqual({ query, results: [{ title: 'A' }], error: expect.stringMatching(/failed/) })
    expect(searchMock).toHaveBeenCalledWith('US', 1)
  })

  it('returns empty results + error on failure', async () => {
    searchMock.mockRejectedValueOnce(new Error('boom'))
    const event = makeEvent({ authorization: 'Bearer test-bearer-0123456789abcdef0123456789' }, { query: 'oil' })
    const result = (await handler(event)) as { query: string; results: unknown[]; error?: string }
    expect(result.query).toBe('oil')
    expect(result.results).toEqual([])
    expect(result.error).toBe('boom')
  })
})
