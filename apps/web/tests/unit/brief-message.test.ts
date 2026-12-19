import { describe, expect, it } from 'vitest'
import { briefMessage, type BriefToSend } from '../../server/lib/briefs/message'
import { DATA_ONLY_GAP } from '../../server/lib/briefs/present'
import { pushPayload } from '../../server/lib/notifications-messages'
import { briefCall, briefContent, briefSource } from './support/brief-fixtures'

const brief: BriefToSend = {
  id: 'b1', kind: 'morning', market: null, localDate: '2026-12-19', trigger: null, content: briefContent(), sources: [briefSource('s1')],
}
const APP = 'https://t.example.com'

describe('briefMessage', () => {
  it('pushes the headline and opens the brief', () => {
    const m = briefMessage(brief, APP)
    expect(m).toMatchObject({ kind: 'brief', dedupeKey: 'brief:b1', url: '/briefs/b1', subject: 'Morning brief: Chip export rules tighten' })
    expect(pushPayload(m)).toEqual({ title: m.subject, body: 'Two holdings are exposed.', url: '/briefs/b1', tag: 'brief:b1' })
  })

  it('carries the summary, decisions, developments and link in both bodies', () => {
    const m = briefMessage(brief, APP)
    for (const body of [m.bodyText, m.bodyHtml]) {
      for (const text of [
        'Two holdings are exposed.', 'Trim US.AAA', 'confidence 60%', 'reason for US.AAA', 'limit for US.AAA',
        'New export licence rule', 'Confirmed', 'Sales to one region need a licence.', 'The rule was expected.', 'Example News',
        'https://news.example.com/s1', `${APP}/briefs/b1`,
      ]) expect(body).toContain(text)
      expect(body).not.toContain('reason for US.BBB')
    }
  })

  it('escapes everything the model and the sources wrote', () => {
    const evil = '<img src=x onerror="alert(1)">'
    const m = briefMessage({
      ...brief,
      content: briefContent({
        headline: evil, summary: evil, gaps: [evil],
        calls: [briefCall(evil, 'sell', { reason: evil, invalidation: evil })],
        developments: [{ title: evil, evidence: 'reported', sourceIds: ['s1', 's2'], meaning: evil, counterpoint: evil, symbols: [evil], isNew: true }],
      }),
      sources: [
        briefSource('s1', { title: evil, publisher: evil, url: 'https://x.example/"><script>alert(1)</script>' }),
        briefSource('s2', { title: 'bad link', url: 'javascript:alert(1)' }),
      ],
    }, APP)
    expect(m.bodyHtml).not.toMatch(/<img|<script|javascript:/i)
    expect(m.bodyHtml).toContain('&lt;img')
    expect(m.bodyText).not.toContain('javascript:')
  })

  it('keeps the subject on one line', () => {
    const m = briefMessage({ ...brief, content: briefContent({ headline: 'one\r\nBcc: x@example.com' }) }, null)
    expect(m.subject).not.toMatch(/[\r\n]/)
  })

  it('says when nothing needs a decision, and what could not be read', () => {
    const m = briefMessage({ ...brief, content: briefContent({ calls: [], gaps: ['Filings could not be read.'] }) }, null)
    expect(m.bodyText).toContain('No call needs a decision.')
    expect(m.bodyText).toContain('Filings could not be read.')
    expect(m.bodyHtml).not.toContain('href="/briefs')
  })

  it('labels a data-only brief instead of calling it quiet', () => {
    const m = briefMessage({ ...brief, content: briefContent({ calls: [], developments: [], gaps: [DATA_ONLY_GAP] }) }, null)
    expect(m.bodyText).toContain('Data only')
    expect(m.bodyText).not.toContain('No call needs a decision.')
  })

  it('names the market of a session brief and the reason for an event brief', () => {
    expect(briefMessage({ ...brief, kind: 'market_close', market: 'HK' }, null).subject).toMatch(/^HK close: /)
    const event = briefMessage({
      ...brief, kind: 'event', market: 'US', trigger: { type: 'move', symbol: 'US.AAA', movePct: -7.2, impactPct: -0.9, volatilityPct: 2 },
    }, null)
    expect(event.subject).toMatch(/^Event brief: /)
    expect(event.bodyText).toContain('US.AAA moved -7.20%')
  })
})
