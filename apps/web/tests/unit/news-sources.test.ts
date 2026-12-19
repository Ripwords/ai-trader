import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('limits searchWithFallback to chat and the dossier management search', () => {
  const callers = readdirSync('server', { recursive: true })
    .filter(path => path.endsWith('.ts') && path !== 'lib/search.ts')
    .filter(path => /\bsearchWithFallback\b/.test(readFileSync(`server/${path}`, 'utf8')))
  expect(callers.sort()).toEqual(['llm/research/dossier.ts', 'llm/tools.ts'])
})

it('routes all other provider access through the news backup policy', () => {
  const callers = readdirSync('server', { recursive: true })
    .filter(path => path.endsWith('.ts') && path !== 'lib/search.ts')
    .filter(path => /\bsearchInOrder\b|api\.search\.brave\.com|api\.tavily\.com|BRAVE_API_KEY|TAVILY_API_KEY/.test(readFileSync(`server/${path}`, 'utf8')))
  expect(callers).toEqual(['lib/news-backup.ts'])
})
