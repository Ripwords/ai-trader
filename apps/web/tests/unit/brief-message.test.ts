import { describe, expect, it } from 'vitest'
import { briefMessage, type BriefToSend } from '../../server/lib/briefs/message'
import { DATA_ONLY_GAP } from '../../server/lib/briefs/present'
import { pushPayload } from '../../server/lib/notifications-messages'
import { briefCall, briefContent, briefFigures, briefIdeas, briefSource, callResearch, weekendContent } from './support/brief-fixtures'

const brief: BriefToSend = {
  id: 'b1', kind: 'morning', market: null, localDate: '2026-12-19', trigger: null, content: briefContent(), sources: [briefSource('s1')],
}
const APP = 'https://t.example.com'

describe('briefMessage', () => {
  it('emails a general view with its sources and no-idea line without changing push', () => {
    const general = { symbol: 'US.AAA', text: 'Revisit AAA at <20 times earnings.', sourceIds: ['s1'] }
    const content = briefContent({ calls: [], developments: [], general, ideas: briefIdeas({ shown: [] }) })
    const m = briefMessage({ ...brief, content }, APP)
    expect(pushPayload(m)).toEqual(pushPayload(briefMessage(brief, APP)))
    for (const body of [m.bodyText, m.bodyHtml]) {
      expect(body).toMatch(/general view/i)
      expect(body).toContain('Not checked by the agents, so no order is queued.')
      expect(body).toContain('No new idea passed today.')
      expect(body).toContain('story s1')
      expect(body).not.toContain('No call needs a decision.')
    }
    expect(m.bodyHtml).toContain('&lt;20')
    expect(m.bodyHtml).toContain('<details>')
    expect(m.bodyText).toContain(general.text)
    const plain = briefMessage({ ...brief, content: { ...content, gaps: [DATA_ONLY_GAP] } }, APP)
    expect(plain.bodyText).toContain(general.text)
    expect(pushPayload(plain).body).toBe('Data only. Two holdings are exposed.')
  })

  it('pushes the headline and opens the brief', () => {
    const m = briefMessage(brief, APP)
    expect(m).toMatchObject({ kind: 'brief', dedupeKey: 'brief:b1', url: '/briefs/b1', subject: 'Morning brief: Chip export rules tighten' })
    expect(pushPayload(m)).toEqual({ title: m.subject, body: 'Two holdings are exposed.', url: '/briefs/b1', tag: 'brief:b1' })
  })

  it('pushes only the first sentence of the summary, and emails all of it', () => {
    const m = briefMessage({ ...brief, content: briefContent({ summary: 'Two holdings are exposed. Nothing else moved.', gaps: ['x'] }) }, APP)
    expect(pushPayload(m).body).toBe('Some data was missing. Two holdings are exposed.')
    for (const body of [m.bodyText, m.bodyHtml]) expect(body).toContain('Nothing else moved.')
  })

  it('reads headline, summary, figures, what happened, to decide, then the link, in both bodies', () => {
    const m = briefMessage({ ...brief, content: briefContent({ figures: briefFigures() }) }, APP)
    for (const body of [m.bodyText, m.bodyHtml]) {
      const order = [
        'Two holdings are exposed.', 'Investments -0.84% (-USD 1,234) · US.AAA -5.20% · US.BBB +1.05%',
        'New export licence rule', 'Sales to one region need a licence.', 'https://news.example.com/s1',
        'Trim US.AAA', 'sell 1 of 4 shares · you sold 1 on 14 Dec', 'reason for US.AAA', `${APP}/briefs/b1`,
      ].map(t => body.indexOf(t))
      expect(order).not.toContain(-1)
      expect(order).toEqual([...order].sort((x, y) => x - y))
    }
  })

  it('links the debate behind a decision, in the owner\'s day', () => {
    const content = briefContent({ research: { 'US.AAA': callResearch({ rating: 'reduce' }) } })
    const m = briefMessage({ ...brief, content }, APP, 'Asia/Kuala_Lumpur')
    expect(m.bodyText).toContain(`reason for US.AAA\nAgents agree: reduce, 20 Dec: ${APP}/research/US.AAA?run=run-1`)
    expect(m.bodyHtml).toMatch(/<a href="https:\/\/t\.example\.com\/research\/US\.AAA\?run=run-1"[^>]*>Agents agree: reduce, 20 Dec<\/a>/)
    const unlinked = briefMessage({ ...brief, content }, null, 'Asia/Kuala_Lumpur')
    for (const body of [unlinked.bodyText, unlinked.bodyHtml]) {
      expect(body).toContain('Agents agree: reduce, 20 Dec')
      expect(body).not.toContain('/research/')
    }
    expect(briefMessage(brief, APP).bodyText).not.toContain('Agents agree')
  })

  it('puts a new idea after the decisions, and does not call the day quiet because of it', () => {
    const send = (calls: ReturnType<typeof briefCall>[]) => briefMessage({
      ...brief, content: briefContent({ calls, ideas: briefIdeas(), research: { 'US.NEW': callResearch() } }),
    }, APP)
    const both = send([briefCall('US.NEW', 'buy'), briefCall('US.AAA', 'trim')])
    for (const body of [both.bodyText, both.bodyHtml]) {
      const order = ['Trim US.AAA', 'Buy US.NEW', 'Newcomer Inc. · not in your portfolio', 'reason for US.NEW', 'Agents agree: buy', 'Read the full brief'].map(t => body.indexOf(t))
      expect(order).not.toContain(-1)
      expect(order).toEqual([...order].sort((x, y) => x - y))
      expect(body.match(/Buy US\.NEW/g)).toHaveLength(1)
    }
    const alone = send([briefCall('US.NEW', 'buy')])
    expect(alone.bodyText).toContain('NEW IDEA')
    for (const body of [alone.bodyText, alone.bodyHtml]) expect(body).not.toMatch(/to decide|No call needs a decision/i)
    expect(pushPayload(both).body).toBe('Two holdings are exposed.')
  })

  it('says when no idea passed and when none could be looked for', () => {
    const send = (screened: number | null) => briefMessage({ ...brief, content: briefContent({ ideas: briefIdeas({ screened, shown: [] }) }) }, APP)
    for (const [m, line] of [[send(15), 'No new idea passed today.'], [send(null), 'New ideas could not be looked for today.']] as const) {
      for (const body of [m.bodyText, m.bodyHtml]) expect(body).toContain(line)
    }
    expect(briefMessage(brief, APP).bodyText).not.toMatch(/new idea/i)
  })

  it('leaves the rest to the page', () => {
    const m = briefMessage(brief, APP)
    for (const body of [m.bodyText, m.bodyHtml]) {
      for (const text of ['US.BBB', 'US.CCC', 'The rule was expected.', 'limit for US.AAA', 'confidence', 'Confirmed', 'Investments', 'not to rely on']) {
        expect(body).not.toContain(text)
      }
    }
  })

  it('marks thin evidence, and puts what was already reported last', () => {
    const [first] = briefContent().developments
    const m = briefMessage({ ...brief, content: briefContent({ developments: [
      { ...first!, title: 'Old story', isNew: false }, { ...first!, title: 'Rumoured deal', evidence: 'speculative' },
    ] }) }, APP)
    for (const body of [m.bodyText, m.bodyHtml]) {
      expect(body).toContain('Speculative')
      expect(body).toContain('already reported')
      expect(body.indexOf('Rumoured deal')).toBeLessThan(body.indexOf('Old story'))
    }
  })

  it('escapes everything the model and the sources wrote', () => {
    const evil = '<img src=x onerror="alert(1)">'
    const m = briefMessage({
      ...brief,
      content: briefContent({
        headline: evil, summary: evil, gaps: [evil],
        calls: [briefCall(evil, 'sell', { reason: evil, invalidation: evil }), briefCall('US.NEW', 'buy')],
        ideas: briefIdeas({ shown: [{ symbol: 'US.NEW', name: evil, watched: false }] }),
        research: { [evil]: callResearch({ rating: evil, runId: evil }) },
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

  it('counts what not to rely on in one line that opens the page, and says when nothing needs a decision', () => {
    const send = (gaps: string[], app: string | null) => briefMessage({ ...brief, content: briefContent({ calls: [], gaps }) }, app)
    const m = send(['Filings could not be read.', 'News was late.'], APP)
    for (const body of [m.bodyText, m.bodyHtml]) {
      expect(body).toContain('No call needs a decision.')
      expect(body).toContain('2 things not to rely on')
      expect(body).not.toContain('Filings could not be read.')
    }
    expect(m.bodyHtml).toMatch(/<a href="https:\/\/t\.example\.com\/briefs\/b1"[^>]*>2 things not to rely on<\/a>/)
    const unlinked = send(['Filings could not be read.'], null)
    expect(unlinked.bodyHtml).toContain('1 thing not to rely on')
    expect(unlinked.bodyHtml).not.toContain('href="/briefs')
  })

  it('leaves it to the headline and summary to say a brief is data only, and never calls it quiet', () => {
    const send = (gaps: string[]) => briefMessage({
      ...brief, content: briefContent({ headline: 'Analysis not available', calls: [briefCall('US.AAA', 'no_view')], developments: [], gaps }),
    }, null)
    const bare = send([DATA_ONLY_GAP])
    expect(bare.bodyHtml).not.toContain('Data only')
    for (const body of [bare.bodyText, bare.bodyHtml]) {
      for (const absent of ['No call needs a decision.', 'could not be completed', 'US.AAA', 'not to rely on']) expect(body).not.toContain(absent)
    }
    expect(send(['Filings could not be read.', DATA_ONLY_GAP]).bodyText).toContain('1 thing not to rely on')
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

  it('gives each item one source, the first with a safe link, with its publisher', () => {
    const content = briefContent()
    content.developments[0]!.sourceIds = ['s1', 's2', 's3']
    const m = briefMessage({
      ...brief, content, sources: [briefSource('s1', { url: 'javascript:alert(1)' }), briefSource('s2', { publisher: null, kind: 'filing' }), briefSource('s3')],
    }, null)
    expect(m.bodyHtml).toMatch(/<a href="https:\/\/news\.example\.com\/s2"[^>]*>story s2<\/a> · filing/)
    expect(m.bodyText).toContain('story s2 · filing: https://news.example.com/s2')
    for (const body of [m.bodyText, m.bodyHtml]) expect(body).not.toMatch(/story s[13]/)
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

it('labels the last session and groups weekend email stories without changing push', () => {
  const message = briefMessage({ ...brief, content: weekendContent() }, APP, 'Asia/Kuala_Lumpur')
  expect(pushPayload(message)).toEqual(pushPayload(briefMessage(brief, APP)))
  for (const body of [message.bodyText, message.bodyHtml]) {
    expect(body).toMatch(/Last session.*Investments.*Malaysia.*Flood warning.*Earlier story.*World.*Shipping disrupted.*Your holdings.*New export licence rule/is)
  }
  const world = weekendContent()
  world.developments = world.developments.filter(d => d.area === 'global')
  const only = briefMessage({ ...brief, content: world }, APP)
  expect(only.bodyText).not.toMatch(/Malaysia|Your holdings|What happened/i)
  expect(only.bodyHtml).toContain('World')
})
