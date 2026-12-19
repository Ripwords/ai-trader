// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useVisiblePoll } from '../../app/composables/useVisiblePoll'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('follows the rate it is given, and stops at null, when hidden and when unmounted', async () => {
  const every = ref<number | null>(1000)
  const refresh = vi.fn()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const show = async (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state)
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
  }
  const w = mount({ setup: () => { useVisiblePoll(refresh, () => every.value) }, template: '<i />' })
  vi.advanceTimersByTime(2000)
  expect(refresh).toHaveBeenCalledTimes(2)
  every.value = 5000
  await nextTick()
  vi.advanceTimersByTime(5000)
  expect(refresh).toHaveBeenCalledTimes(3)
  await show('hidden')
  vi.advanceTimersByTime(20_000)
  expect(refresh).toHaveBeenCalledTimes(3)
  await show('visible')
  expect(refresh).toHaveBeenCalledTimes(4)
  every.value = null
  await nextTick()
  await show('hidden')
  await show('visible')
  vi.advanceTimersByTime(20_000)
  expect(refresh).toHaveBeenCalledTimes(4)
  every.value = 1000
  await nextTick()
  w.unmount()
  vi.advanceTimersByTime(20_000)
  expect(refresh).toHaveBeenCalledTimes(4)
  visibility.mockRestore()
})
