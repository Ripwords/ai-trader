import type { BriefContent, BriefFigures, BriefIdeas, BriefSource, CallResearch } from '../../../types/briefs'

type Call = BriefContent['calls'][number]

export function briefCall(symbol: string, action: Call['action'], over: Partial<Call> = {}): Call {
  return { symbol, action, confidence: 60, reason: `reason for ${symbol}`, sourceIds: [], invalidation: `limit for ${symbol}`, ...over }
}

export function briefSource(id: string, over: Partial<BriefSource> = {}): BriefSource {
  return {
    id, title: `story ${id}`, url: `https://news.example.com/${id}`, publisher: 'Example News',
    publishedAt: '2026-12-18T21:30:00.000Z', kind: 'news', firstSeenAt: '2026-12-18T22:00:00.000Z', ...over,
  }
}

export function briefContent(over: Partial<BriefContent> = {}): BriefContent {
  return {
    headline: 'Chip export rules tighten',
    summary: 'Two holdings are exposed.',
    developments: [{
      title: 'New export licence rule', evidence: 'confirmed', sourceIds: ['s1'], meaning: 'Sales to one region need a licence.',
      counterpoint: 'The rule was expected.', symbols: ['US.AAA'], isNew: true,
    }],
    calls: [briefCall('US.AAA', 'trim'), briefCall('US.BBB', 'hold'), briefCall('US.CCC', 'no_view')],
    watch: ['US.BBB reports on Tuesday.'],
    gaps: [],
    ...over,
  }
}

/** Finished on 20 Dec in Kuala Lumpur and 19 Dec in UTC. */
export function callResearch(over: Partial<CallResearch> = {}): CallResearch {
  return { runId: 'run-1', rating: 'buy', ownerVerdict: 'add', finishedAt: '2026-12-19T22:00:00.000Z', ...over }
}

export function briefIdeas(over: Partial<BriefIdeas> = {}): BriefIdeas {
  return { screened: 15, shown: [{ symbol: 'US.NEW', name: 'Newcomer Inc.', watched: false }], ...over }
}

export function briefFigures(over: Partial<BriefFigures> = {}): BriefFigures {
  return {
    day: { changePct: -0.84, change: -1234.4, currency: 'USD' },
    movers: [{ symbol: 'US.AAA', changePct: -5.2 }, { symbol: 'US.BBB', changePct: 1.05 }],
    positions: { 'US.AAA': { held: 4, trimShares: 1, lastSale: { date: '2026-12-14', shares: 1 }, salesRead: true } },
    ...over,
  }
}

export function weekendContent(): BriefContent {
  const story = briefContent().developments[0]!
  return briefContent({ figures: briefFigures(), developments: [
    { ...story, area: 'holdings' },
    { ...story, area: 'local', title: 'Earlier story', isNew: false },
    { ...story, area: 'global', title: 'Shipping disrupted' },
    { ...story, area: 'local', title: 'Flood warning' },
  ] })
}
