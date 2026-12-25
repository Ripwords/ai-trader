// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref, Suspense } from 'vue'
import { beforeEach, expect, it, vi } from 'vitest'

let loads = 0
/** Per test, because resetModules keeps a mocked module that has already loaded. */
function mockEditor(load: () => void = () => {}) {
  vi.doMock('../../app/components/algo/CodeEditor.vue', () => {
    loads++
    load()
    return {
      __esModule: true,
      default: {
        props: ['modelValue', 'rows'],
        emits: ['update:modelValue'],
        template: '<textarea class="stub-editor" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
      },
    }
  })
}

const post = vi.fn()

async function openPage() {
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useHead', () => {})
  vi.stubGlobal('useOverlay', () => ({ create: vi.fn() }))
  vi.stubGlobal('navigateTo', vi.fn())
  vi.stubGlobal('$fetch', post)
  vi.stubGlobal('useFetch', async (url: string) => ({
    data: ref(url.endsWith('/state') ? { kill_active: false } : []), error: ref(null), refresh: vi.fn(),
  }))
  const Page = (await import('../../app/pages/algo/index.vue')).default
  const w = mount(defineComponent({ render: () => h(Suspense, null, { default: () => h(Page) }) }), {
    global: {
      stubs: {
        PageHeader: { template: '<header><slot name="lead" /><slot name="actions" /></header>' },
        UButton: { props: ['label'], template: '<button>{{ label }}</button>' },
        NuxtLink: true,
        UIcon: true,
      },
    },
  })
  await flushPromises()
  return w
}
const click = async (w: Awaited<ReturnType<typeof openPage>>, label: string) => {
  await w.findAll('button').find(b => b.text() === label)!.trigger('click')
  await vi.dynamicImportSettled()
  await flushPromises()
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  loads = 0
})

it('loads the code editor when the new strategy form opens, and saves what is typed in it', async () => {
  mockEditor()
  post.mockResolvedValue({ id: 'x' })
  const w = await openPage()
  expect(loads).toBe(0)
  await click(w, 'new strategy')
  expect(loads).toBe(1)
  await w.find('.stub-editor').setValue('def on_bar(c): pass')
  await click(w, 'create')
  expect(post).toHaveBeenCalledWith('/api/algo/strategies', {
    method: 'POST', body: expect.objectContaining({ code: 'def on_bar(c): pass' }),
  })
})

it('says so when the code editor cannot load', async () => {
  mockEditor(() => { throw new Error('chunk is gone') })
  const w = await openPage()
  await click(w, 'new strategy')
  expect(w.text()).toContain('The code editor could not load. Reload the page.')
  await click(w, 'create')
  expect(post).not.toHaveBeenCalled()
})
