import { describe, expect, expectTypeOf, it } from 'vitest'
import { searchConfirmationOf, searchResultsOf, toolGuideOf, toolOutputOf, type ChatToolOutput } from '../../app/utils/chat-tool-output'
import type { KLineResponse } from '../../server/llm/http'

const kline = { code: 'US.NVDA', ktype: '1d', bars: [] }

describe('toolOutputOf', () => {
  it('returns the output of a finished call to the named tool', () => {
    const part = { type: 'tool-market_kline', toolCallId: 'c', state: 'output-available', input: {}, output: kline }
    expect(toolOutputOf(part, 'market_kline')).toBe(kline)
  })

  it('is undefined for another tool', () => {
    const part = { type: 'tool-search_news', toolCallId: 'c', state: 'output-available', input: {}, output: kline }
    expect(toolOutputOf(part, 'market_kline')).toBeUndefined()
  })

  it('is undefined before the output is available', () => {
    const part = { type: 'tool-market_kline', toolCallId: 'c', state: 'input-available', input: {} }
    expect(toolOutputOf(part, 'market_kline')).toBeUndefined()
  })

  it('reads dynamic tool parts by toolName', () => {
    const part = { type: 'dynamic-tool', toolName: 'market_kline', toolCallId: 'c', state: 'output-available', input: {}, output: kline }
    expect(toolOutputOf(part, 'market_kline')).toBe(kline)
  })

  it('is undefined for anything that is not a tool part', () => {
    expect(toolOutputOf({ type: 'text', text: 'hi' }, 'market_kline')).toBeUndefined()
    expect(toolOutputOf(null, 'market_kline')).toBeUndefined()
  })

  it('types the output from the server tool definitions', () => {
    expectTypeOf<ChatToolOutput<'market_kline'>>().toEqualTypeOf<KLineResponse>()
  })
})

describe('searchResultsOf', () => {
  it.each(['search_news', 'search_web'])('reads static and dynamic saved %s results only on success', (toolName) => {
    const results = [{ title: 'News', url: 'https://example.test', content: 'Story' }]
    for (const part of [{ type: `tool-${toolName}` }, { type: 'dynamic-tool', toolName }]) {
      const done = { ...part, state: 'output-available', output: { results } }
      expect(searchResultsOf(done)).toBe(results)
      expect(searchResultsOf({ ...done, output: { results: [] } })).toEqual([])
      expect(searchResultsOf({ ...done, output: { results: 'bad' } })).toBeUndefined()
      expect(searchResultsOf({ ...done, state: 'input-available' })).toBeUndefined()
      expect(searchResultsOf({ ...done, state: 'output-error' })).toBeUndefined()
    }
  })
})

describe('toolGuideOf', () => {
  const guide = { categories: [], commands: [], notes: [] }

  it('returns the guide carried by a tool-guide data part', () => {
    expect(toolGuideOf({ type: 'data-tool-guide', data: guide })).toBe(guide)
  })

  it('is undefined for any other part', () => {
    expect(toolGuideOf({ type: 'data-other', data: guide })).toBeUndefined()
    expect(toolGuideOf({ type: 'text', text: 'hi' })).toBeUndefined()
    expect(toolGuideOf({ type: 'data-tool-guide' })).toBeUndefined()
    expect(toolGuideOf(null)).toBeUndefined()
  })
})

it('distinguishes a request to confirm a search from saved results and unfinished calls', () => {
  const query = 'cup final'
  for (const part of [{ type: 'tool-search_web' }, { type: 'dynamic-tool', toolName: 'search_web' }]) {
    const done = { ...part, state: 'output-available', output: { status: 'needs_confirmation', query } }
    expect(searchConfirmationOf(done)).toBe(query)
    expect(searchResultsOf(done)).toBeUndefined()
    expect(searchConfirmationOf({ ...done, state: 'input-available' })).toBeUndefined()
    expect(searchConfirmationOf({ ...done, output: { results: [] } })).toBeUndefined()
  }
})
