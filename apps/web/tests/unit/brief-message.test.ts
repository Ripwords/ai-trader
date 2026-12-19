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

  it('labels warnings in both bodies and says when nothing needs a decision', () => {
    const m = briefMessage({ ...brief, content: briefContent({ calls: [], gaps: ['Filings could not be read.'] }) }, null)
    expect(m.bodyText).toContain('No call needs a decision.')
    expect(m.bodyText).toContain('WHAT NOT TO RELY ON')
    expect(m.bodyHtml).toContain('What not to rely on')
    expect(m.bodyText).toContain('Filings could not be read.')
    expect(m.bodyHtml).not.toContain('href="/briefs')
  })

  it('leaves it to the headline and summary to say a brief is data only, and never calls it quiet', () => {
    const send = (gaps: string[]) => briefMessage({
      ...brief, content: briefContent({ headline: 'Analysis not available', calls: [briefCall('US.AAA', 'no_view')], developments: [], gaps }),
    }, null)
    const bare = send([DATA_ONLY_GAP])
    expect(bare.bodyHtml).not.toContain('Data only')
    for (const body of [bare.bodyText, bare.bodyHtml]) {
      for (const repeat of ['No call needs a decision.', 'could not be completed', 'US.AAA']) expect(body).not.toContain(repeat)
      expect(body).not.toMatch(/what not to rely on/i)
    }
    const partial = send(['Filings could not be read.', DATA_ONLY_GAP])
    expect(partial.bodyText).toContain('- Filings could not be read.')
    expect(partial.bodyText).not.toContain('could not be completed')
  })

  it('opens the push with a warning when the brief is data only or has gaps, and not the email', () => {
    const push = (gaps: string[]) => {
      const m = briefMessage({ ...brief, content: briefContent({ gaps }) }, null)
      expect(m.bodyHtml).not.toMatch(/Data only\.|Some data was missing\./)
      return pushPayload(m).body
    }
    expect(push([])).toBe('Two holdings are exposed.')
    expect(push(['Filings could not be read.'])).toBe('Some data was missing. Two holdings are exposed.')
    expect(push(['Filings could not be read.', DATA_ONLY_GAP])).toBe('Data only. Two holdings are exposed.')
  })

  it('links each source by its title and names the publisher after it', () => {
    const content = briefContent()
    content.developments[0]!.sourceIds = ['s1', 's2', 's3']
    const m = briefMessage({ ...brief, content, sources: [briefSource('s1'), briefSource('s2'), briefSource('s3', { publisher: null, kind: 'filing' })] }, null)
    for (const [id, publisher] of [['s1', 'Example News'], ['s2', 'Example News'], ['s3', 'filing']]) {
      expect(m.bodyHtml).toMatch(new RegExp(`<a href="https://news.example.com/${id}"[^>]*>story ${id}</a> · ${publisher}`))
      expect(m.bodyText).toContain(`story ${id} · ${publisher}: https://news.example.com/${id}`)
    }
  })

  it('names the market of a session brief and the reason for an event brief', () => {
    expect(briefMessage({ ...brief, kind: 'market_close', market: 'HK' }, null).subject).toMatch(/^HK close: /)
    const event = briefMessage({
      ...brief, kind: 'event', market: 'US', trigger: { type: 'move', symbol: 'US.AAA', movePct: -7.2, reason: 'AAA is down 7.2% today.' },
    }, null)
    expect(event.subject).toMatch(/^Event brief: /)
    expect(event.bodyText).toContain('Why now: AAA is down 7.2% today.')
  })
})
