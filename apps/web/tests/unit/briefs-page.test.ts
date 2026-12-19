// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import BriefsPage from '../../app/pages/briefs/index.vue'
import type { BriefListItem } from '../../server/lib/briefs/read'

const polls = vi.hoisted(() => [] as { refresh: () => unknown; every: () => number | null }[])
vi.mock('~/composables/useVisiblePoll', () => ({
  useVisiblePoll: (refresh: () => unknown, every: () => number | null) => { polls.push({ refresh, every }) },
}))
afterEach(() => {
  vi.unstubAllGlobals()
  polls.length = 0
})

const item: BriefListItem = {
  id: 'a', kind: 'morning', market: null, localDate: '2026-12-19', status: 'complete', dueAt: '', finishedAt: null, error: null, headline: 'Quiet', decisions: 0,
}

function show(briefs: BriefListItem[], query: { tab?: string } = {}) {
  const refreshed: string[] = []
  const list = { briefs, total: briefs.length, kinds: ['morning'], latestId: 'a', active: [], failedMorning: null, timezone: 'UTC' }
  const fetched = (url: string) => ({ data: ref(url === '/api/briefs' ? list : null), error: ref(null), refresh: async () => { refreshed.push(url) } })
  for (const [name, value] of Object.entries({
    computed, ref, watch, useFetch: fetched, useLazyFetch: fetched, definePageMeta: () => {}, useHead: () => {},
    useRoute: () => ({ query }), useRouter: () => ({}), useToast: () => ({}),
  })) vi.stubGlobal(name, value)
  const w = mount(BriefsPage, { global: { stubs: {
    PageHeader: true, PageState: true, UTabs: true, UButton: true, USelect: true, UPagination: true, BriefLoader: true, BriefList: true, BriefScorecard: true,
  } } })
  return Object.assign(w, { refreshed })
}

describe('briefs page', () => {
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

  it('has no such link when the brief shown is the only one', () => {
    expect(show([item]).find('a[href="#all-briefs"]').exists()).toBe(false)
  })
})
