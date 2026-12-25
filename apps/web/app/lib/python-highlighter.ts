export type HighlightPython = (code: string) => string

let loading: Promise<HighlightPython> | undefined

const plain: HighlightPython = code =>
  `<pre class="shiki"><code>${code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code></pre>`

async function load(): Promise<HighlightPython> {
  // Not `import('shiki')`: its full bundle ships every language and theme plus a wasm regex engine.
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, { default: python }, { default: theme }] = await Promise.all([
    import('shiki/core'),
    import('shiki/engine/javascript'),
    import('shiki/langs/python.mjs'),
    import('shiki/themes/github-dark-default.mjs'),
  ])
  const highlighter = await createHighlighterCore({ langs: [python], themes: [theme], engine: createJavaScriptRegexEngine() })
  return (code) => {
    try {
      return highlighter.codeToHtml(code, { lang: 'python', theme: 'github-dark-default' })
    } catch (err) {
      console.error('python highlighting failed', err)
      return plain(code)
    }
  }
}

/** The app's one Python highlighter, loaded on first use. Never rejects: code stays uncoloured if it fails, and the next call retries a failed load. */
export function loadPythonHighlighter(): Promise<HighlightPython> {
  loading ??= load().catch((err: unknown) => {
    console.error('python highlighter failed to load', err)
    loading = undefined
    return plain
  })
  return loading
}
