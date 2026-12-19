import { onMounted, watch } from 'vue'
import { useDocumentVisibility, useIntervalFn } from '@vueuse/core'

/** Refreshes on an interval while the page is visible, and at once when it comes back. */
export function useVisiblePoll(refresh: () => unknown, everyMs: number): void {
  const visibility = useDocumentVisibility()
  const { pause, resume } = useIntervalFn(() => { void refresh() }, everyMs, { immediate: false })
  watch(visibility, (v) => {
    if (v === 'visible') {
      void refresh()
      resume()
    }
    else pause()
  })
  onMounted(() => { if (visibility.value === 'visible') resume() })
}
