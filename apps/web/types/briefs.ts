import { z } from 'zod'

/** The scheduled kinds plus `event`, raised between briefs by a deterministic trigger. */
export const BRIEF_KINDS = ['morning', 'market_open', 'midday', 'market_close', 'event'] as const
export type BriefKind = typeof BRIEF_KINDS[number]

export const MARKETS = ['US', 'HK', 'SG', 'MY', 'CN', 'JP'] as const
export type Market = typeof MARKETS[number]

/** `checking`: written, and waiting for the agents to debate its recommendations. Never shown as advice. */
export const BRIEF_STATUSES = ['pending', 'running', 'checking', 'complete', 'failed', 'skipped'] as const
export type BriefStatus = typeof BRIEF_STATUSES[number]

/** One scheduled brief. `localDate` is the owner's date for a morning brief, the exchange's date otherwise. */
export interface BriefSlot {
  /** Unique: `<kind>:<market or ALL>:<localDate>`, or `event:<symbol or PORTFOLIO>:<trigger>:<localDate>`. */
  slotKey: string
  kind: BriefKind
  /** Null for the morning brief, which covers every market, and for portfolio-wide events. */
  market: Market | null
  localDate: string
  dueAt: Date
}

export const briefSettingsSchema = z.object({
  enabled: z.boolean(),
  /** Wall-clock HH:mm in the timezone set under Settings → Notifications. */
  morningTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:mm'),
  kinds: z.object({
    morning: z.boolean(),
    market_open: z.boolean(),
    midday: z.boolean(),
    market_close: z.boolean(),
    event: z.boolean(),
  }),
  /** Null follows the markets the owner holds. */
  markets: z.array(z.enum(MARKETS)).min(1).nullable(),
  /** Leave orders in the approval queue. Nothing is ever placed by a brief. */
  queueOrders: z.boolean(),
})
export type BriefSettings = z.infer<typeof briefSettingsSchema>

export const DEFAULT_BRIEF_SETTINGS: BriefSettings = {
  enabled: true,
  morningTime: '07:30',
  kinds: { morning: true, market_open: true, midday: true, market_close: true, event: true },
  markets: null,
  queueOrders: true,
}

/** `no_view` means the evidence is too thin to judge. It is shown, and never graded. */
export const CALL_ACTIONS = ['buy', 'add', 'hold', 'trim', 'sell', 'no_view'] as const
export type CallAction = typeof CALL_ACTIONS[number]

/** How well sourced a development is. */
export const EVIDENCE_LEVELS = ['confirmed', 'reported', 'speculative'] as const

export const briefOptionSchema = z.object({
  symbol: z.string().min(1).max(32).nullable(),
  text: z.string().trim().min(1).max(260).refine(t => t.split(/\s+/).length <= 35, 'Use at most 35 words.'),
  sourceIds: z.array(z.string()),
})
export type BriefOption = z.infer<typeof briefOptionSchema>

export const DEVELOPMENT_AREAS = ['local', 'global', 'holdings'] as const
export const WEEKEND_LIMITS = { local: 3, global: 3, holdings: 2, total: 6 }

export const briefContentSchema = z.object({
  headline: z.string().min(1).max(100),
  summary: z.string().min(1).max(320),
  developments: z.array(z.object({
    area: z.enum(DEVELOPMENT_AREAS).optional(),
    title: z.string().min(1).max(100),
    evidence: z.enum(EVIDENCE_LEVELS),
    /** Ids of gathered evidence, never free-form URLs. */
    sourceIds: z.array(z.string()).min(1),
    /** What it means beyond the headline: who gains or loses, and through what mechanism. */
    meaning: z.string().min(1).max(260),
    /** The strongest reason that reading could be wrong or already priced in. */
    counterpoint: z.string().min(1).max(200),
    symbols: z.array(z.string()),
    /** False when an earlier brief already reported it and nothing has changed. */
    isNew: z.boolean(),
  })).max(WEEKEND_LIMITS.total),
  calls: z.array(z.object({
    symbol: z.string().min(1).max(32),
    action: z.enum(CALL_ACTIONS),
    /** Chance the call proves right at its final horizon by the grading rule, in percent. */
    confidence: z.number().int().min(0).max(100),
    reason: z.string().min(1).max(220),
    sourceIds: z.array(z.string()),
    /** The observable fact that would make the call wrong. */
    invalidation: z.string().min(1).max(160),
  })).max(60),
  general: briefOptionSchema.extend({ unchecked: z.literal(true).optional() }).optional(),
  watch: z.array(z.string().max(160)).max(3),
  /** What could not be read, so silence is never mistaken for "nothing happened". */
  gaps: z.array(z.string().max(160)),
})

/** What one holding looks like before a sale, so a trim that would empty it is never a surprise. */
export interface PositionFacts {
  held: number
  /** Shares a trim would sell: a third, in whole lots. Null when that is less than one lot. */
  trimShares: number | null
  /** The owner's newest sale in the last 90 days. Null when none is known. */
  lastSale: { date: string, shares: number | null } | null
  /** False when some of the trade history could not be read, so there may be sales beyond lastSale. */
  salesRead: boolean
}

/** Set by code from what was gathered, never by the model. */
export interface BriefFigures {
  /** The investments total since the previous close. Null parts are unknown. */
  /** `coveragePct` is set only when some holdings have no previous close, so the move leaves them out. */
  day: { changePct: number | null, change: number | null, currency: string, coveragePct?: number } | null
  /** The largest moves by effect on the investments total, at most four. */
  movers: Array<{ symbol: string, changePct: number }>
  positions: Record<string, PositionFacts>
}

/** The agents debate behind one recommendation. */
export interface CallResearch {
  runId: string
  /** The rating after the valuation check. */
  rating: string
  ownerVerdict: string | null
  finishedAt: string
}

/** What became of the ideas from outside the portfolio. Set by code. */
export interface BriefIdeas {
  /** Stocks that passed the screen. Null when the screen could not be read, so nothing was looked for. */
  screened: number | null
  /** The buys that are new ideas: held in no account. Watched says whether it is on the watchlist. */
  shown: Array<{ symbol: string, name: string, watched: boolean }>
}

/** Briefs written before 2026-12-20 have no figures and longer texts; those before 2026-12-21 no research or ideas. */
export type BriefContent = z.infer<typeof briefContentSchema> & {
  figures?: BriefFigures
  /** By symbol. Every buy, add, trim and sell in a published brief has an entry. */
  research?: Record<string, CallResearch>
  ideas?: BriefIdeas
}

export type BriefAnswer = BriefContent & { options: BriefOption[] }

/** A written brief while its recommendations are being debated. Private: never sent to the browser. */
export interface BriefDraft {
  content: BriefContent & { options?: BriefOption[] }
  planStep?: BriefOption
  sources: BriefSource[]
  calls: DraftCall[]
}

/** A call as it will be recorded if it is published. */
export interface DraftCall {
  symbol: string
  action: CallAction
  confidence: number
  reason: string
  invalidation: string
  priceAtCall: number | null
  currency: string | null
  benchmarkSymbol: string | null
  benchmarkAtCall: number | null
  qty: number | null
}

export interface BriefSource {
  id: string
  title: string
  url: string
  publisher: string | null
  publishedAt: string | null
  /** filing and data are primary; news is secondary. */
  kind: 'filing' | 'data' | 'news'
  /** When the app first saw this story, across all briefs. */
  firstSeenAt: string
}

export interface BriefView {
  id: string
  kind: BriefKind
  market: Market | null
  localDate: string
  status: BriefStatus
  content: BriefContent | null
  sources: BriefSource[]
  error: string | null
  createdAt: string
  finishedAt: string | null
}

export const CALL_OUTCOMES = ['right', 'wrong', 'flat'] as const
export type CallOutcome = typeof CALL_OUTCOMES[number]

export const OWNER_RESPONSES = ['approved', 'rejected', 'ignored'] as const
export type OwnerResponse = typeof OWNER_RESPONSES[number]

/** Trading sessions after the call at which it is graded. The last one is the verdict; the others are progress. */
export const CALL_HORIZONS = [20, 63, 126] as const
export type CallHorizon = typeof CALL_HORIZONS[number]

/** Below this many final verdicts the scorecard shows counts and no rate. */
export const MIN_GRADED_FOR_RATE = 30
