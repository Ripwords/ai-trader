import { computed, onMounted, onScopeDispose, watch } from 'vue'
import { useDocumentVisibility } from '@vueuse/core'

/** Refreshes at the given rate while the page is visible, and at once when it comes back. A null rate stops both. */
export function useVisiblePoll(refresh: () => unknown, everyMs: () => number | null): void {
  const visibility = useDocumentVisibility()
  const every = computed(() => visibility.value === 'visible' ? everyMs() : null)
  let timer: ReturnType<typeof setInterval> | undefined
  function restart() {
    clearInterval(timer)
    if (every.value) timer = setInterval(() => { void refresh() }, every.value)
  }
  onMounted(() => {
    restart()
    watch(every, restart)
    watch(visibility, () => { if (every.value) void refresh() })
  })
  onScopeDispose(() => clearInterval(timer))
}
