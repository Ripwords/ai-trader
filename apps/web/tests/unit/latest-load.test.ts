import { describe, expect, it, vi } from 'vitest'
import { isReactive, reactive } from 'vue'
import type { UIMessage } from 'ai'
import { latestLoad, leaveToolOutputsRaw } from '../../app/lib/thread-load'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('latestLoad', () => {
  it('installs only the newest load, whichever finishes last', async () => {
    const { run } = latestLoad()
    const [a, b, install] = [deferred<string>(), deferred<string>(), vi.fn()]
    const runs = [run(() => a.promise, install, vi.fn()), run(() => b.promise, install, vi.fn())]
    b.resolve('b')
    a.resolve('a')
    await Promise.all(runs)
    expect(install.mock.calls).toEqual([['b']])
  })

  it.each(['resolve', 'reject'] as const)('drops a cancelled load that ends with %s', async (ending) => {
    const { run, cancel, loading } = latestLoad()
    const [a, install, fail] = [deferred<string>(), vi.fn(), vi.fn()]
    const done = run(() => a.promise, install, fail)
    cancel()
    expect(loading.value).toBe(false)
    if (ending === 'resolve') a.resolve('a')
    else a.reject(new Error('gone'))
    await done
    expect(install).not.toHaveBeenCalled()
    expect(fail).not.toHaveBeenCalled()
  })

  it('stays loading until the newest load is installed', async () => {
    const { run, loading } = latestLoad()
    const [a, b] = [deferred<string>(), deferred<string>()]
    const first = run(() => a.promise, vi.fn(), vi.fn())
    const second = run(() => b.promise, () => expect(loading.value).toBe(true), vi.fn())
    a.resolve('a')
    await first
    expect(loading.value).toBe(true)
    b.resolve('b')
    await second
    expect(loading.value).toBe(false)
  })

  it('reports a failed load and stops loading', async () => {
    const { run, loading } = latestLoad()
    const fail = vi.fn()
    await run(() => Promise.reject(new Error('404')), vi.fn(), fail)
    expect(fail).toHaveBeenCalledWith(new Error('404'))
    expect(loading.value).toBe(false)
  })
})

it('leaves tool outputs untracked and accepts a saved message without parts', () => {
  const output = { bars: [1] }
  const messages = [
    { id: 'old', role: 'user' },
    { id: 'a', role: 'assistant', parts: [{ type: 'tool-market_kline', toolCallId: 'k', state: 'output-available', input: {}, output }] },
  ] as UIMessage[]
  leaveToolOutputsRaw(messages)
  expect(isReactive(reactive({ output }).output)).toBe(false)
})
