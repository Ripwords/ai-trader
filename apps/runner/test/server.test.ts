import { afterEach, expect, it, vi } from 'vitest'

const registry = vi.hoisted(() => vi.fn())
vi.mock('../src/turns.js', () => ({
  TurnRegistry: class {
    constructor(slots: number) {
      registry(slots)
      // Stop startup before it creates directories or opens listeners.
      throw new Error('registry constructed')
    }
  },
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it.each([
  ['2', 4], ['0', 4], ['oops', 4], ['5.5', 4], ['Infinity', 4], ['4', 4], ['8', 8],
] as const)('starts the registry with enough slots for all analysts when configured with %s', async (value, slots) => {
  vi.resetModules()
  vi.stubEnv('RUNNER_SECRET', 's'.repeat(32))
  vi.stubEnv('RUNNER_MAX_BACKGROUND', value)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  await expect(import('../src/server.js')).rejects.toThrow('registry constructed')
  expect(registry).toHaveBeenLastCalledWith(slots)
  if (Number(value) < 4) expect(warn).toHaveBeenCalledWith(expect.stringContaining('RUNNER_MAX_BACKGROUND'))
})
