import { createHighlighter } from 'shiki'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadPythonHighlighter } from '../../app/lib/python-highlighter'

const SAMPLE = `import math
from dataclasses import dataclass

@dataclass(frozen=True)
class Signal:
    """Docstring with 'quotes' and a \\n escape."""
    side: str = "BUY"
    qty: int = 0x10

async def on_bar(ctx, *args, **kwargs) -> None:
    # comment
    fast, slow = ctx.sma(10), ctx.sma(30)
    msg = f"{fast:.2f} vs {slow!r}" if fast is not None else r"\\d+"
    while True and not (1e-3 < fast <= 2_000):
        ctx.buy(qty=1, tag=b'x'); break
    return lambda x: x ** 2
`

describe('loadPythonHighlighter', () => {
  it('renders the same HTML as the full shiki bundle', async () => {
    const full = await createHighlighter({ themes: ['github-dark-default'], langs: ['python'] })
    const expected = (code: string) => full.codeToHtml(code, { lang: 'python', theme: 'github-dark-default' })
    const highlight = await loadPythonHighlighter()
    expect(highlight(SAMPLE)).toBe(expected(SAMPLE))
    for (const line of [...SAMPLE.split('\n'), ' ']) expect(highlight(line)).toBe(expected(line))
  })

  it('shares one highlighter between callers', async () => {
    expect(await loadPythonHighlighter()).toBe(await loadPythonHighlighter())
  })

  // The strategy assistant starts its review after colouring, so a failure here must not reach it.
  describe('when colouring fails', () => {
    afterEach(() => { vi.doUnmock('shiki/core'); vi.resetModules() })
    const PLAIN = '<pre class="shiki"><code>a &lt; b &amp;&amp; c &gt; d</code></pre>'
    const loadWith = async (createHighlighterCore: () => unknown) => {
      vi.resetModules()
      vi.doMock('shiki/core', () => ({ createHighlighterCore }))
      return (await import('../../app/lib/python-highlighter')).loadPythonHighlighter
    }

    it('returns escaped plain code if the highlighter cannot load, then tries again', async () => {
      const create = vi.fn().mockRejectedValueOnce(new Error('chunk gone')).mockResolvedValue({ codeToHtml: () => 'coloured' })
      const load = await loadWith(create)
      expect((await load())('a < b && c > d')).toBe(PLAIN)
      expect((await load())('a')).toBe('coloured')
    })

    it('returns escaped plain code if the browser cannot run a pattern', async () => {
      const load = await loadWith(async () => ({ codeToHtml: () => { throw new SyntaxError('invalid group specifier name') } }))
      expect((await load())('a < b && c > d')).toBe(PLAIN)
    })
  })
})
