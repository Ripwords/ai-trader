// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, nextTick, onMounted, reactive, ref, useTemplateRef } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SettingsPage from '../../app/pages/settings.vue'
import BriefsSettings from '../../app/components/settings/BriefsSettings.vue'
import NotificationsSettings from '../../app/components/settings/NotificationsSettings.vue'
import { DEFAULT_BRIEF_SETTINGS } from '../../types/briefs'
import { DEFAULT_NOTIFICATION_SETTINGS } from '../../types/notifications'

const input = { props: ['modelValue'], emits: ['update:modelValue'], template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)">' }
const stubs = {
  USwitch: { props: ['modelValue'], emits: ['update:modelValue'], template: '<button role="switch" @click="$emit(\'update:modelValue\', !modelValue)" />' },
  UButton: { props: ['label', 'disabled', 'loading'], template: '<button :disabled="disabled">{{ label }}</button>' },
  URadioGroup: input, UCheckboxGroup: true, UInput: input, USelectMenu: input,
  UFormField: { template: '<div><slot /></div>' }, ClientOnly: { template: '<div><slot /></div>' },
  NuxtLink: true, PageState: true, SchedulerHeartbeat: true,
}
let put: ReturnType<typeof vi.fn>
let refresh: ReturnType<typeof vi.fn>
beforeEach(() => {
  put = vi.fn(async () => ({}))
  refresh = vi.fn(async () => {})
  vi.stubGlobal('$fetch', put)
  vi.stubGlobal('useLazyFetch', () => ({ data: ref({ devices: [] }), refresh: async () => {} }))
  vi.stubGlobal('useOverlay', () => ({}))
})
afterEach(() => vi.unstubAllGlobals())

function show(form: typeof BriefsSettings | typeof NotificationsSettings, response: object) {
  vi.stubGlobal('useFetch', () => ({ data: ref(response), pending: ref(false), error: ref(null), refresh }))
  return mount(form, { global: { stubs } })
}
const briefs = () => show(BriefsSettings, { settings: DEFAULT_BRIEF_SETTINGS, timezone: 'UTC' })
const notifications = () => show(NotificationsSettings, { settings: DEFAULT_NOTIFICATION_SETTINGS, emailConfigured: true, pushConfigured: true })
const save = (w: VueWrapper) => w.findAll('button').find(b => b.text() === 'save')!
const toggle = (w: VueWrapper, name: string) => w.get(`[aria-label="${name}"]`).trigger('click')

it('labels every notification category with its channels in readable text', () => {
  const labels = notifications().findAll('li span').filter(s => ['email + push', 'push only'].includes(s.text()))
  expect(labels).toHaveLength(5)
  for (const label of labels) expect(label.classes()).toContain('text-sm')
})

it.each([['briefs', briefs, 'Events brief'], ['notifications', notifications, 'Reminders']] as const)(
  'locks every control of the %s form until the save and its refresh are done', async (_, open, name) => {
    const w = open()
    await toggle(w, name)
    const controls = w.findAll('[role="switch"], input')
    const locked = () => controls.filter(c => c.element.closest('fieldset')?.disabled).length
    expect(locked()).toBe(0)
    let saved!: (v: object) => void
    let refreshed!: () => void
    put.mockReturnValueOnce(new Promise(r => { saved = r }))
    refresh.mockReturnValueOnce(new Promise<void>(r => { refreshed = r }))
    await save(w).trigger('click')
    expect(locked()).toBe(controls.length)
    saved({})
    await flushPromises()
    expect(refresh).toHaveBeenCalledOnce()
    expect(locked()).toBe(controls.length)
    refreshed()
    await flushPromises()
    expect(locked()).toBe(0)
  })

describe('turning briefs off with an invalid field', () => {
  it.each([
    ['no market chosen', async (w: VueWrapper) => { await w.get('[aria-label="Markets"]').setValue('chosen') }],
    ['no morning time', async (w: VueWrapper) => { await w.get('input[type="time"]').setValue('') }],
  ])('saves the stored value in place of %s', async (_, spoil) => {
    const w = briefs()
    await spoil(w)
    expect(save(w).attributes('disabled')).toBeDefined()
    await toggle(w, 'Write briefs')
    expect(save(w).attributes('disabled')).toBeUndefined()
    await save(w).trigger('click')
    expect(put).toHaveBeenCalledWith('/api/settings/briefs', { method: 'PUT', body: { ...DEFAULT_BRIEF_SETTINGS, enabled: false } })
  })

  it('does the same when only the kind that shows the field is off', async () => {
    const w = briefs()
    await w.get('input[type="time"]').setValue('')
    await toggle(w, 'Morning brief')
    await save(w).trigger('click')
    expect(put.mock.lastCall![1].body).toMatchObject({ morningTime: DEFAULT_BRIEF_SETTINGS.morningTime, kinds: { morning: false } })
  })
})

it('keeps the brief draft and shows the saved timezone after visiting Notifications', async () => {
  const route = reactive({ query: { tab: 'briefs' } })
  let timezone = 'UTC'
  const fetched = () => {
    const data = ref({ settings: DEFAULT_BRIEF_SETTINGS, timezone })
    return { data, pending: ref(false), error: ref(null), refresh: async () => {
      data.value = { settings: DEFAULT_BRIEF_SETTINGS, timezone }
    } }
  }
  for (const [key, value] of Object.entries({
    computed, reactive, useTemplateRef, onMounted, useToast: () => ({}), useRoute: () => route,
    useRouter: () => ({}), useFetch: fetched,
  })) vi.stubGlobal(key, value)
  const w = mount(SettingsPage, { global: {
    components: { BriefsSettings },
    stubs: { ...stubs, UTabs: true, PageHeader: true, NotificationsSettings: true, TradingSettings: true, MemorySettings: true, PromptsSettings: true },
  } })
  await w.get('input[type="time"]').setValue('08:30')
  await toggle(w, 'Queue orders for approval')
  route.query.tab = 'notifications'
  await nextTick()
  timezone = 'Asia/Tokyo'
  route.query.tab = 'briefs'
  await flushPromises()
  expect(w.text()).toContain(timezone)
  await save(w).trigger('click')
  expect(put).toHaveBeenCalledWith('/api/settings/briefs', {
    method: 'PUT', body: { ...DEFAULT_BRIEF_SETTINGS, morningTime: '08:30', queueOrders: false },
  })
})
