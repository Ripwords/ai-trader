import { isToolUIPart, type UIMessage } from 'ai'
import { markRaw, readonly, ref } from 'vue'

/** Loads where only the newest counts: starting another, or cancelling, discards the one before it. */
export function latestLoad() {
  let newest = 0
  const loading = ref(false)

  function cancel() {
    newest++
    loading.value = false
  }

  async function run<T>(work: () => Promise<T>, install: (result: T) => void, fail: (error: unknown) => void) {
    const mine = ++newest
    loading.value = true
    try {
      const result = await work()
      if (mine === newest) install(result)
    } catch (error) {
      if (mine === newest) fail(error)
    } finally {
      if (mine === newest) loading.value = false
    }
  }

  return { run, cancel, loading: readonly(loading) }
}

/** Tool results are only ever replaced, so Vue need not track inside them (a chart holds hundreds of candles). */
export function leaveToolOutputsRaw(messages: UIMessage[]) {
  for (const part of messages.flatMap(m => m.parts ?? [])) {
    if (isToolUIPart(part) && part.output && typeof part.output === 'object') markRaw(part.output)
  }
}
