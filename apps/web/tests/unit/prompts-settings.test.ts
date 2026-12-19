// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { computed, reactive, ref } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import PromptsSettings from '../../app/components/settings/PromptsSettings.vue'

afterEach(() => vi.unstubAllGlobals())

it('marks the saved prompt on its row and shows the warning only in the open editor', async () => {
  const warning = 'search_news was retired. Use search_web(kind="news").'
  const prompt = {
    id: 'chat.system', group: 'chat', label: 'Chat', default: 'Default', modified: true,
    override: 'Use search_news.', retiredToolWarnings: [warning],
  }
  const data = ref({ prompts: [prompt] })
  vi.stubGlobal('useFetch', () => ({ data }))
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('reactive', reactive)
  const w = mount(PromptsSettings, {
    global: { stubs: {
      PageState: true, PromptEditor: true, UIcon: true,
      UBadge: { props: ['label'], template: '<span>{{ label }}</span>' },
    } },
  })
  const row = w.get('button')
  expect(row.text()).toContain('retired tool')
  expect(w.text()).not.toContain(warning)
  await row.trigger('click')
  expect(w.get('li.text-sm').text()).toContain(warning)
  expect(w.text()).toMatch(/saved prompt replaces the (whole|entire) default.*newer rules.*update.*reset/i)
  data.value.prompts = [{ ...prompt, override: 'Use search_web.', retiredToolWarnings: [] }]
  await w.vm.$nextTick()
  expect(row.text()).not.toContain('retired tool')
  expect(w.text()).not.toContain('newer rules')
  expect(w.text()).not.toContain(warning)
})
