export type HighlightPython = (code: string) => string

let loading: Promise<HighlightPython> | undefined

async function load(): Promise<HighlightPython> {
  // Not `import('shiki')`: its full bundle ships every language and theme plus a wasm regex engine.
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, { default: python }, { default: theme }] = await Promise.all([
    import('shiki/core'),
    import('shiki/engine/javascript'),
    import('shiki/langs/python.mjs'),
    import('shiki/themes/github-dark-default.mjs'),
  ])
  const highlighter = await createHighlighterCore({ langs: [python], themes: [theme], engine: createJavaScriptRegexEngine() })
  return code => highlighter.codeToHtml(code, { lang: 'python', theme: 'github-dark-default' })
}

/** The app's one Python highlighter, loaded on first use. A failed load is retried on the next call. */
export function loadPythonHighlighter(): Promise<HighlightPython> {
  loading ??= load().catch((err: unknown) => {
    loading = undefined
    throw err
  })
  return loading
}
