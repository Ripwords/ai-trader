// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { Suspense, h } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'

const MD = '## Summary\n\nNVDA is **up**.\n\n- one\n- two `code`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n'
const show = (component: object, props: object) =>
  mount({ render: () => h(Suspense, null, { default: () => h(component, props) }) })
const settle = async () => { for (let i = 0; i < 5; i++) { await flushPromises(); await new Promise(r => setTimeout(r, 5)) } }

afterEach(() => { vi.doUnmock('@comark/vue'); vi.resetModules() })

describe('lazy Comark', () => {
  it.each([{}, { streaming: true }, { options: { autoClose: false } }])('renders what Comark renders with %o', async (extra) => {
    const { Comark: direct } = await import('@comark/vue')
    const { Comark } = await import('../../app/lib/comark')
    const props = { markdown: MD, class: 'prose-invert', ...extra }
    const [lazy, plain] = [show(Comark, props), show(direct, props)]
    await settle()
    expect(lazy.html()).toBe(plain.html())
    expect(lazy.find('strong').text()).toBe('up')
  })

  it('follows a streaming reply', async () => {
    const { Comark } = await import('../../app/lib/comark')
    const w = mount({ props: { md: String }, setup: (p: { md?: string }) => () => h(Suspense, null, { default: () => h(Comark, { markdown: p.md, streaming: true }) }) }, { props: { md: 'one' } })
    await settle()
    await w.setProps({ md: 'one **two**' })
    await settle()
    expect(w.find('strong').text()).toBe('two')
  })

  // Opening a thread scrolls to its end once; text that arrives a tick later leaves it short of the end.
  it('renders as promptly as Comark itself once warm', async () => {
    const { Comark: direct } = await import('@comark/vue')
    const { Comark, warmComark } = await import('../../app/lib/comark')
    await warmComark()
    const ticksToRender = async (component: object) => {
      const w = show(component, { markdown: 'a **b**' })
      let ticks = 0
      while (!w.find('strong').exists() && ticks < 100) { await Promise.resolve(); ticks++ }
      return ticks
    }
    expect(await ticksToRender(Comark)).toBe(await ticksToRender(direct))
  })

  it('still shows the reply as plain text when the renderer cannot load', async () => {
    vi.doMock('@comark/vue', () => { throw new Error('chunk gone') })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { Comark } = await import('../../app/lib/comark')
    const w = show(Comark, { markdown: 'first\n\nsecond', class: 'prose-invert' })
    await settle()
    expect(w.text()).toBe('first\n\nsecond')
    expect(w.get('div').classes()).toEqual(expect.arrayContaining(['whitespace-pre-wrap', 'prose-invert']))
  })

  it('tries again for the next reply after a failed load', async () => {
    vi.doMock('@comark/vue', () => { throw new Error('chunk gone') })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { Comark } = await import('../../app/lib/comark')
    show(Comark, { markdown: 'a' })
    await settle()
    vi.doUnmock('@comark/vue')
    const w = show(Comark, { markdown: 'b **c**' })
    await settle()
    expect(w.find('strong').text()).toBe('c')
  })
})
