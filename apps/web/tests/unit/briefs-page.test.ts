// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import BriefList from '../../app/components/briefs/BriefList.vue'
import BriefReader from '../../app/components/briefs/BriefReader.vue'
import BriefLoader from '../../app/components/briefs/BriefLoader.vue'
import BriefProgress from '../../app/components/briefs/BriefProgress.vue'
import BriefsPage from '../../app/pages/briefs/index.vue'
import type { BriefListItem } from '../../server/lib/briefs/read'
import { DEFAULT_NOTIFICATION_SETTINGS } from '../../types/notifications'

const polls = vi.hoisted(() => [] as { refresh: () => unknown; every: () => number | null }[])
vi.mock('~/composables/useVisiblePoll', () => ({
  useVisiblePoll: (refresh: () => unknown, every: () => number | null) => { polls.push({ refresh, every }) },
}))
afterEach(() => {
  vi.unstubAllGlobals()
  polls.length = 0
  document.body.innerHTML = ''
})

const item: BriefListItem = {
  id: 'a', kind: 'morning', market: null, localDate: '2026-12-19', status: 'complete', dueAt: '', startedAt: null, finishedAt: null, error: null, headline: 'Quiet', decisions: 0,
}

const stubs = { PageState: true, UTabs: true, USelect: true, UPagination: true, BriefLoader: true, BriefReader: true, BriefList: true, BriefScorecard: true, UButton: {
  props: ['label', 'disabled'], emits: ['click'], template: '<button :disabled="disabled" @click="$emit(\'click\')">{{ label }}</button>',
}, PageHeader: { template: '<header><slot name="actions" /></header>' } }

function show(briefs: BriefListItem[], query: { tab?: string } = {}, active: BriefListItem[] = [], enabled = true) {
  const refreshed: string[] = []
  const list = ref({ briefs, total: briefs.length, kinds: ['morning'], latestId: 'a', active, failedMorning: null, timezone: 'UTC' })
  /** What the server has by the next refresh. */
  const server = { list: list.value }
  const toasts: { title: string }[] = []
  const post = vi.fn(async () => ({ id: 'n', added: true }))
  const fetched = (url: string) => ({
    data: url === '/api/briefs' ? list : ref(url === '/api/settings/briefs' ? { settings: { enabled, kinds: {} }, timezone: 'UTC' } : null),
    error: ref(null),
    refresh: async () => { refreshed.push(url); if (url === '/api/briefs') list.value = { ...server.list } },
  })
  for (const [name, value] of Object.entries({
    computed, nextTick, ref, watch, useFetch: fetched, useLazyFetch: fetched, definePageMeta: () => {}, useHead: () => {}, $fetch: post,
    useRoute: () => ({ query }), useRouter: () => ({}), useToast: () => ({ add: (t: { title: string }) => toasts.push(t) }),
  })) vi.stubGlobal(name, value)
  const w = mount(BriefsPage, { attachTo: document.body, global: {
    stubs: { ...stubs, BriefList: false, NuxtLink: { template: '<a><slot /></a>' } }, components: { BriefProgress, BriefList },
  } })
  const poll = async (next: Partial<typeof server.list>) => {
    server.list = { ...server.list, ...next }
    await polls[0]!.refresh()
    await nextTick()
  }
  const button = (label: string) => w.findAll('button').find(b => b.text() === label)
  return Object.assign(w, { refreshed, server, toasts, post, poll, button, news: () => w.get('[role="status"]').text() })
}

const checking: BriefListItem = { ...item, id: 'c', status: 'checking', headline: null, checking: { total: 3, done: 1 } }
const waiting: BriefListItem = { ...item, id: 'n', status: 'pending', headline: null }

describe('briefs page', () => {
  it('follows late orders unless the cached settings disable them', () => {
    const data = ref({ settings: { enabled: true, queueOrders: false } })
    const brief = { ...item, finishedAt: new Date().toISOString(), calls: [{ action: 'trim', proposal: null, ownerResponse: null }] }
    vi.stubGlobal('useFetch', () => ({ data: ref(brief), error: ref(null), refresh: vi.fn() }))
    vi.stubGlobal('useNuxtData', (key: string) => {
      expect(key).toBe('brief-settings')
      return { data }
    })
    mount(BriefLoader, { props: { id: item.id }, global: { stubs: { BriefReader: true, PageState: true } } })
    const poll = polls[0]!
    expect(poll.every()).toBeNull()
    data.value.settings.queueOrders = true
    expect(poll.every()).toBeGreaterThan(0)
    data.value.settings.enabled = false
    expect(poll.every()).toBeNull()
  })

  it('offers a way past a long brief to the list, on narrow screens only', () => {
    const w = show([item, { ...item, id: 'b' }])
    const jump = w.get('a[href="#all-briefs"]')
    expect(jump.text()).toBe('all briefs')
    expect(jump.classes()).toEqual(expect.arrayContaining(['lg:hidden', 'text-sm']))
    expect(w.find('#all-briefs').exists()).toBe(true)
    expect(w.html().indexOf('#all-briefs')).toBeLessThan(w.html().indexOf('brief-loader'))
  })

  it('polls only the open tab, and refreshes a tab when it is opened', async () => {
    const query = reactive<{ tab?: string }>({})
    const { refreshed } = show([item], query)
    const rates = () => {
      const out: Record<string, number | null> = {}
      for (const p of polls) {
        refreshed.length = 0
        void p.refresh()
        out[refreshed[0]!] = p.every()
      }
      refreshed.length = 0
      return out
    }
    expect(rates()).toEqual({ '/api/briefs': expect.any(Number), '/api/briefs/scorecard': null })
    query.tab = 'scorecard'
    await nextTick()
    expect(refreshed).toEqual(['/api/briefs/scorecard'])
    expect(rates()).toEqual({ '/api/briefs': null, '/api/briefs/scorecard': expect.any(Number) })
  })

  it('shows one panel for each brief in progress, and follows them closely', () => {
    const w = show([item], {}, [checking, { ...waiting, kind: 'event' }])
    expect(w.findAll('section[aria-label]').map(s => s.attributes('aria-label'))).toEqual(['Morning brief in progress', 'Event brief in progress'])
    expect(w.text()).toContain('1 of 3 recommendations checked.')
    expect(polls[0]!.every()).toBe(15_000)
  })

  it('keeps following a written brief with briefs off, but not one nothing will pick up', () => {
    expect(show([item], {}, [checking], false).findComponent(BriefProgress).exists()).toBe(true)
    const page = show([waiting, item], {}, [waiting], false)
    expect(page.findComponent(BriefProgress).exists()).toBe(false)
    expect(page.text()).not.toContain('Waiting to start')
    expect(page.text()).toContain('Paused')
  })

  it('takes the owner to the morning brief in progress instead of disabling the button', async () => {
    const w = show([item], {}, [{ ...waiting, id: 'e', kind: 'event' }, checking])
    expect(w.button('run morning brief')).toBeUndefined()
    const busy = w.button('brief in progress')!
    expect(busy.attributes('disabled')).toBeUndefined()
    await busy.trigger('click')
    await flushPromises()
    expect(document.activeElement?.id).toBe('progress-c')
    expect(w.post).not.toHaveBeenCalled()
  })

  it('can still run a morning brief while only an event brief is in progress', () => {
    expect(show([item], {}, [{ ...checking, kind: 'event' }]).button('run morning brief')).toBeDefined()
  })

  it.each([true, false])('shows the panel at once after a press (added: %s)', async added => {
    const w = show([item])
    w.post.mockResolvedValueOnce({ id: 'n', added })
    w.server.list = { ...w.server.list, active: [waiting] }
    await w.button('run morning brief')!.trigger('click')
    await flushPromises()
    expect(document.activeElement?.id).toBe('progress-n')
    expect(w.button('brief in progress')).toBeDefined()
    expect(w.post).toHaveBeenCalledTimes(1)
    expect(w.toasts).toEqual([])
  })

  it('says so when the brief in progress ended before the press reached the server', async () => {
    const w = show([item])
    w.post.mockResolvedValueOnce({ id: 'c', added: false })
    await w.button('run morning brief')!.trigger('click')
    await flushPromises()
    expect(w.toasts).toMatchObject([{ title: 'The brief in progress has just ended' }])
  })

  it('tells a screen reader what changed, and nothing on a poll that changed nothing', async () => {
    const w = show([item], {}, [checking])
    expect(w.news()).toBe('')
    await w.poll({ active: [{ ...checking }] })
    expect(w.news()).toBe('')
    await w.poll({ active: [{ ...checking, checking: { total: 3, done: 2 } }] })
    expect(w.news()).toBe('Morning brief: 2 of 3 recommendations checked.')
    await w.poll({ active: [], latestId: 'c' })
    expect(w.news()).toBe('Morning brief is ready.')
    expect(w.findComponent(BriefProgress).exists()).toBe(false)
  })

  it('tells a screen reader when the brief failed', async () => {
    const w = show([item], {}, [checking])
    await w.poll({ active: [], briefs: [{ ...checking, status: 'failed', checking: null, error: 'no agent' }, item] })
    expect(w.news()).toBe('Morning brief: Failed: no agent')
  })

  it('has no such link when the brief shown is the only one', () => {
    expect(show([item]).find('a[href="#all-briefs"]').exists()).toBe(false)
  })
})

describe('progress panel', () => {
  const settings = { settings: { ...DEFAULT_NOTIFICATION_SETTINGS, email: 'me@example.com' }, emailConfigured: true, pushConfigured: true }
  function panel(brief: BriefListItem, notifications: unknown = null, devices: unknown = null) {
    vi.stubGlobal('useLazyFetch', (url: string) => ({ data: ref(url.includes('push') ? devices : notifications) }))
    return mount(BriefProgress, { props: { brief, timezone: 'UTC' } })
  }

  it('marks the current step and the finished ones without relying on colour', () => {
    const w = panel(checking)
    expect(w.findAll('li').map(li => li.text())).toEqual(['✓ writing, done', 'agents checking', 'publishing'])
    expect(w.findAll('li').map(li => li.attributes('aria-current'))).toEqual([undefined, 'step', undefined])
  })
  it('mentions email and push only once both are known', () => {
    expect(panel(checking, settings, { devices: [{}] }).text()).toContain('It also arrives by email and push.')
    expect(panel(checking, settings).text()).not.toContain('It also arrives')
    expect(panel(checking).text()).not.toContain('It also arrives')
  })
})

describe('the page of one brief', () => {
  it('stops polling a paused brief even when opened directly without cached settings', () => {
    const brief = ref({ ...waiting, paused: true, calls: [], timezone: 'UTC', content: null, sources: [] })
    vi.stubGlobal('useFetch', () => ({ data: brief, error: ref(null), refresh: vi.fn() }))
    vi.stubGlobal('useLazyFetch', () => ({ data: ref(null) }))
    vi.stubGlobal('useNuxtData', () => ({ data: ref(null) }))
    const w = mount(BriefLoader, { props: { id: waiting.id }, global: { components: { BriefReader }, stubs: { PageState: true } } })
    expect(polls[0]!.every()).toBeNull()
    expect(w.text()).toContain('Paused')
    expect(w.text()).not.toContain('Waiting to start')
  })

  it('turns from progress into the brief, and says it is ready once', async () => {
    const brief = ref<unknown>({ ...checking, calls: [], timezone: 'UTC' })
    const fetched = () => ({ data: brief, error: ref(null), refresh: vi.fn() })
    for (const [name, value] of Object.entries({
      computed, ref, watch, useFetch: fetched, useLazyFetch: () => ({ data: ref(null) }), useNuxtData: () => ({ data: ref(null) }),
      definePageMeta: () => {}, useHead: () => {}, useRoute: () => ({ params: { id: 'c' } }),
    })) vi.stubGlobal(name, value)
    const w = mount(BriefLoader, { props: { id: item.id }, global: { stubs: { BriefReader: true, PageState: true }, components: { BriefProgress } } })
    expect(w.text()).toContain('1 of 3 recommendations checked.')
    expect(w.find('brief-reader-stub').exists()).toBe(false)
    expect(polls[0]!.every()).toBe(30_000)
    brief.value = { ...checking, status: 'complete', checking: null, calls: [], timezone: 'UTC' }
    await nextTick()
    expect(w.find('brief-reader-stub').exists()).toBe(true)
    expect(w.findComponent(BriefProgress).exists()).toBe(false)
    expect(w.get('[role="status"]').text()).toBe('Morning brief is ready.')
  })
})
