import { describe, it, expect } from 'vitest'
import { buildSystemPrompt } from '../../server/llm/chat-context'

describe('buildSystemPrompt — research suite guidance', () => {
  const p = buildSystemPrompt('not_configured')
  it('documents the investment_research memo sections and presets', () => {
    expect(p).toMatch(/investment_research/)
    expect(p).toMatch(/Bull.*Bear/i)
    expect(p).toMatch(/preset/i)
  })
  it('requires a debate before a buy or add when the dossier verdict is too old', () => {
    const memo = p.split('\n').find(line => line.includes('agentsVerdict'))
    expect(memo).toMatch(/within_7_days.*false.*context only.*buy or add.*DEBATE BEFORE A BUY/i)
  })
  it('documents the question preset reasoning structure', () => {
    expect(p).toMatch(/investment_research.*preset=question/)
    expect(p).toMatch(/first.principles/i)
    expect(p).toMatch(/what would change/i)
  })
  it('separates history from verdict reuse', () => {
    expect(p).toMatch(/research_get.*view=history.*confidence trend.*stale/i)
    expect(p).not.toMatch(/search_news|thesis_tracker|dyp_ask/)
  })
})
