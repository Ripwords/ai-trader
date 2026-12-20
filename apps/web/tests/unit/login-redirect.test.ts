// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { createApp, createError, defineEventHandler, getCookie, sendRedirect, toPlainHandler } from 'h3'
import { ref } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Login from '../../app/pages/login.vue'

beforeEach(() => {
  for (const [key, value] of Object.entries({
    createError, defineEventHandler, getCookie, sendRedirect, useRuntimeConfig: () => ({ sessionSecret: 'secret' }),
    ref, definePageMeta: () => {}, $fetch: async () => ({}),
  })) vi.stubGlobal(key, value)
})
afterEach(() => vi.unstubAllGlobals())

async function request(path: string, cookie: string) {
  const auth = (await import('../../server/middleware/auth')).default
  return toPlainHandler(createApp().use(auth))({ method: 'GET', path, headers: { cookie } })
}

async function login(redirect: unknown) {
  const navigate = vi.fn()
  vi.stubGlobal('useRoute', () => ({ query: { redirect } }))
  vi.stubGlobal('navigateTo', navigate)
  const page = mount(Login)
  await page.get('input').setValue('password')
  await page.get('form').trigger('submit')
  await flushPromises()
  return navigate.mock.calls[0]?.[0]
}

it.each(['', 'session=expired'])('preserves page paths and queries with cookie "%s" and keeps API 401s', async (cookie) => {
  const path = '/research/US.X?run=a%2Bb&view=full'
  const response = await request(path, cookie)
  expect(response.status).toBe(302)
  expect(response.headers).toContainEqual(['location', `/login?redirect=${encodeURIComponent(path)}`])
  expect((await request('/api/briefs', cookie)).status).toBe(401)
})

it.each(['/briefs/a', '/research/US.X?run=a%2Bb&view=full'])('returns to %s after login', async path => {
  expect(await login(path)).toBe(path)
})

it.each([
  '//host', '/\\host', '/a\\b', 'https://host', '/\nhost', '/a\u0000b', '/a\u007fb',
  '/login', '/login?redirect=/briefs', '/LOGIN/', '/a/../login', '/%2Fhost', '/%5Chost', '/%0ahost',
  '/a/..//host', undefined, ['/briefs', '/login'],
])('falls back to home for unsafe or missing destination %j', async redirect => {
  expect(await login(redirect)).toBe('/')
})
