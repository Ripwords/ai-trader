import { describe, expect, it } from 'vitest'
import { retiredToolWarnings } from '../../server/llm/tool-names'
import { GHOSTFOLIO_TOOL_ALLOWLIST } from '../../server/llm/mcp'

describe('saved prompt warnings', () => {
  it('names the old and new tools once each and leaves the override intact', () => {
    const prompt = Object.freeze({ override: 'Run search_news, thesis_tracker and dyp_ask. Repeat search_news.' })
    expect(retiredToolWarnings(prompt.override)).toEqual([
      'search_news was retired. Use search_web(kind="news", topic=...).',
      'thesis_tracker was retired. Use research_get(view="history").',
      'dyp_ask was retired. Use investment_research(preset="question").',
    ])
    expect(prompt.override).toBe('Run search_news, thesis_tracker and dyp_ask. Repeat search_news.')
  })

  it('covers every former Ghostfolio read and the old default wildcard', () => {
    for (const view of GHOSTFOLIO_TOOL_ALLOWLIST) {
      expect(retiredToolWarnings(`Use ghostfolio_${view}.`)).toEqual([
        `ghostfolio_${view} was retired. Use ghostfolio_read(view="${view}").`,
      ])
    }
    expect(retiredToolWarnings('Use ghostfolio_* tools.')).toEqual(['ghostfolio_* was retired. Use ghostfolio_read.'])
  })

  it('ignores absent overrides, active tools, fields, slash commands and longer names', () => {
    expect(retiredToolWarnings(null)).toEqual([])
    expect(retiredToolWarnings('research_get /thesis-tracker ghostfolio_read ghostfolio_status my_search_news')).toEqual([])
  })
})
