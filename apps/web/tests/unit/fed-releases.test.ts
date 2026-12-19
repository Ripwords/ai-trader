import { beforeEach, describe, expect, it, vi } from 'vitest'

const ofetch = vi.fn()
vi.mock('ofetch', () => ({ ofetch: (...args: unknown[]) => ofetch(...args) }))
const { getFedReleases, parseFedFeed } = await import('../../server/lib/fed-releases')

const item = (title: string, slug: string, date: string) => `<item>
  <title>${title}</title>
  <link><![CDATA[https://www.federalreserve.gov/newsevents/pressreleases/${slug}.htm]]></link>
  <pubDate><![CDATA[${date}]]></pubDate></item>`
const FEED = `<?xml version="1.0"?><rss><channel><title>FRB</title>
${item('Federal Reserve issues FOMC statement', 'monetary20261209a', 'Wed, 9 Dec 2026 19:00:00 GMT')}
${item('Minutes of the Board&#39;s discount rate meetings', 'monetary20261124a', 'Tue, 24 Nov 2026 19:00:00 GMT')}
<item><title>Elsewhere</title><link>https://evil.example/x</link><pubDate>Wed, 9 Dec 2026 19:00:00 GMT</pubDate></item>
</channel></rss>`
const PAGE = '<html><nav>Menu</nav><div id="article"><h3>FOMC statement</h3><p>The Committee decided to lower the target range.</p></div><div id="lastUpdate">Last Update</div><footer>Foot</footer></html>'

beforeEach(() => { ofetch.mockReset() })

describe('Federal Reserve releases', () => {
  it('parses the feed, decodes titles and keeps only the Fed\'s own pages', () => {
    expect(parseFedFeed(FEED)).toEqual([
      { title: 'Federal Reserve issues FOMC statement', url: 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20261209a.htm', publishedAt: '2026-12-09T19:00:00.000Z' },
      { title: 'Minutes of the Board\'s discount rate meetings', url: 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20261124a.htm', publishedAt: '2026-11-24T19:00:00.000Z' },
    ])
  })

  it('reads the text of releases since the date and nothing older', async () => {
    ofetch.mockImplementation(async (url: string) => url.endsWith('.xml') ? FEED : PAGE)
    const out = await getFedReleases(new Date('2026-12-05T00:00:00Z'))
    expect(out).toHaveLength(1)
    expect(out[0]!.text).toContain('lower the target range')
    expect(out[0]!.text).not.toMatch(/Menu|Foot|Last Update/)
  })

  it('keeps a release whose page could not be read, with no text', async () => {
    ofetch.mockImplementation(async (url: string) => {
      if (url.endsWith('.xml')) return FEED
      throw new Error('timeout')
    })
    expect((await getFedReleases(new Date('2026-12-05T00:00:00Z')))[0]).toMatchObject({ text: null })
  })

  it('fails when the feed is unreadable or is not a feed, rather than reporting no releases', async () => {
    ofetch.mockResolvedValue('<html>maintenance</html>')
    await expect(getFedReleases(new Date())).rejects.toThrow()
  })
})
