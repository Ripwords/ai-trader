import type { Comark as ComarkRenderer } from '@comark/vue'
import { defineComponent, h, shallowRef } from 'vue'

const PlainText = defineComponent({
  props: { markdown: { type: String, default: '' } },
  setup: props => () => h('div', { class: 'whitespace-pre-wrap [overflow-wrap:anywhere]' }, props.markdown),
})

const renderer = shallowRef<typeof ComarkRenderer | typeof PlainText>()
let loading: Promise<void> | undefined

/** Loads the Markdown renderer, ideally before the first reply. If it cannot load, replies show as plain text and the next one tries again. */
export function warmComark(): Promise<void> {
  loading ??= import('@comark/vue').then(
    (m) => { renderer.value = m.Comark },
    () => {
      renderer.value = PlainText
      loading = undefined
    },
  )
  return loading
}

/**
 * `Comark`, kept out of the first load. Not `defineAsyncComponent`: that adds a tick even when the
 * renderer is loaded, so a thread would open scrolled short of its last message.
 */
export const Comark = defineComponent({
  setup() {
    void warmComark()
    return () => renderer.value ? h(renderer.value) : null
  },
})
