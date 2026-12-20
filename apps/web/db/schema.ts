import { sql } from 'drizzle-orm'
import { bigserial, boolean, date, doublePrecision, index, integer, jsonb, numeric, pgEnum, pgTable, primaryKey, serial, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core'
import type {
  BriefContent, BriefDraft, BriefKind, BriefSource, BriefStatus, CallAction, CallHorizon, CallOutcome, Market, OwnerResponse,
} from '../types/briefs'
import { PROVIDER_KINDS } from '../types/llm'
import { encryptedText } from './encrypted-text'
import type { EmailAttachment } from '../server/lib/email/resend'

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: varchar('name', { length: 64 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
})

export const appSettings = pgTable('app_settings', {
  key: varchar('key', { length: 64 }).primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export const llmProviderKind = pgEnum('llm_provider_kind', PROVIDER_KINDS)

// A configured LLM endpoint. The model selection lives in app_settings under
// key 'llm'. `apiKeyHint` (last four characters) lets the settings list render
// without decrypting, so a rotated ENCRYPTION_KEY still leaves the page usable.
export const llmProviders = pgTable('llm_providers', {
  id: uuid('id').defaultRandom().primaryKey(),
  ownerId: uuid('owner_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  kind: llmProviderKind('kind').notNull(),
  label: varchar('label', { length: 64 }).notNull(),
  baseUrl: text('base_url'),
  apiKey: encryptedText('api_key').notNull(),
  apiKeyHint: varchar('api_key_hint', { length: 8 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

// A named agent: an engine (an API provider, Claude Code or Codex) plus a
// model and how it may act. Jobs (chat, debate roles, ...) point at agents in
// app_settings under key 'agent_jobs'. See types/agents.ts.
export const agents = pgTable('agents', {
  id: uuid('id').defaultRandom().primaryKey(),
  ownerId: uuid('owner_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 64 }).notNull(),
  engine: varchar('engine', { length: 16 }).notNull(),
  // Set only when engine = 'api'. Deleting a provider an agent uses is refused.
  providerId: uuid('provider_id').references(() => llmProviders.id, { onDelete: 'restrict' }),
  modelId: varchar('model_id', { length: 200 }).notNull(),
  effort: varchar('effort', { length: 16 }),
  instructions: text('instructions').notNull().default(''),
  toolAccess: varchar('tool_access', { length: 8 }).notNull(),
  webSearch: boolean('web_search').notNull().default(false),
  backupAgentId: uuid('backup_agent_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, t => ({
  ownerName: uniqueIndex('agents_owner_name_uq').on(t.ownerId, t.name),
}))

export const chatThreads = pgTable('chat_threads', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  // The agent this chat last used; null means the chat job's agent.
  agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, t => ({
  user: index('chat_threads_user_idx').on(t.userId),
}))

export const chatMessages = pgTable('chat_messages', {
  id: serial('id').primaryKey(),
  threadId: uuid('thread_id')
    .notNull()
    .references(() => chatThreads.id, { onDelete: 'cascade' }),
  role: varchar('role', { length: 16 }).notNull(),
  content: jsonb('content').notNull(),
  toolCalls: jsonb('tool_calls'),
  reasoning: jsonb('reasoning'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, t => ({
  thread: index('chat_messages_thread_idx').on(t.threadId),
}))

// Durable facts about the owner that every chat thread shares: standing
// preferences, intentional decisions, acknowledged risks, constraints, goals.
// All of a user's rows go into each chat turn's system prompt, so the count
// and length are capped (types/memory.ts). `source` ∈ {'manual','auto'} is
// who wrote the current text: the owner in Settings, or the extractor that
// runs after a chat turn.
export const chatMemories = pgTable('chat_memories', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  content: text('content').notNull(),
  source: varchar('source', { length: 8 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  user: index('chat_memories_user_idx').on(t.userId),
}))

// Algo trading: strategies, runs, signals.
// `code` is a Python source string executed inside the FastAPI container's
// AST-allowlisted sandbox. `cadence` is one of '1m','5m','15m','1h','1d' —
// the live scheduler's tick interval.
export const algoStrategies = pgTable('algo_strategies', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 128 }).notNull(),
  symbol: varchar('symbol', { length: 32 }).notNull(),
  cadence: varchar('cadence', { length: 8 }).notNull(),
  code: text('code').notNull(),
  enabled: boolean('enabled').notNull().default(false),
  // Backtest configuration — also used by the live scheduler for sizing.
  initialCapital: numeric('initial_capital', { precision: 18, scale: 2 }).notNull().default('100000'),
  commissionBps: integer('commission_bps').notNull().default(10),
  slippageBps: integer('slippage_bps').notNull().default(5),
  sizingMode: varchar('sizing_mode', { length: 16 }).notNull().default('fixed_qty'),
  sizingValue: numeric('sizing_value', { precision: 18, scale: 4 }).notNull().default('1'),
  pyramidingMax: integer('pyramiding_max').notNull().default(1),
  // When true the scheduler queues each signal in order_proposals instead of
  // placing it, and the owner approves it on the Orders page.
  requireApproval: boolean('require_approval').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

// Backtest or live-tick run record. `kind` = 'backtest' | 'live_signal'.
// `status` = 'pending' | 'running' | 'ok' | 'error'.
export const algoRuns = pgTable('algo_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  strategyId: uuid('strategy_id')
    .notNull()
    .references(() => algoStrategies.id, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 16 }).notNull(),
  status: varchar('status', { length: 16 }).notNull().default('pending'),
  equityCurve: jsonb('equity_curve'),
  benchmarkCurve: jsonb('benchmark_curve'),
  priceBars: jsonb('price_bars'),
  trades: jsonb('trades'),
  metrics: jsonb('metrics'),
  error: text('error'),
  startedAt: timestamp('started_at').defaultNow().notNull(),
  finishedAt: timestamp('finished_at'),
}, t => ({
  strategy: index('algo_runs_strategy_idx').on(t.strategyId),
}))

// Live signal emitted by the scheduler. `orderId` is the moomoo paper order
// id once the place_order succeeds (null if signal was emitted but order
// rejected).
export const algoSignals = pgTable('algo_signals', {
  id: serial('id').primaryKey(),
  strategyId: uuid('strategy_id')
    .notNull()
    .references(() => algoStrategies.id, { onDelete: 'cascade' }),
  ts: timestamp('ts').defaultNow().notNull(),
  side: varchar('side', { length: 8 }).notNull(),
  qty: integer('qty').notNull(),
  price: numeric('price', { precision: 18, scale: 6 }),
  orderId: varchar('order_id', { length: 64 }),
  error: text('error'),
}, t => ({
  strategy: index('algo_signals_strategy_idx').on(t.strategyId),
}))

// Per-call LLM token usage + estimated USD cost. One row per chat turn or
// agents pipeline LLM call. `source` distinguishes 'chat' from agents-side
// labels. `modelSpec` is `<provider kind>/<model id>` at call time; the cost is
// null when the model has no pricing entry.
export const llmUsage = pgTable('llm_usage', {
  id: serial('id').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  source: varchar('source', { length: 64 }).notNull(),
  modelSpec: varchar('model_spec', { length: 128 }).notNull(),
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  totalTokens: integer('total_tokens').notNull(),
  estimatedCostUsd: numeric('estimated_cost_usd', { precision: 12, scale: 6 }).default('0'),
  // 'plan': included in a Claude or ChatGPT plan, never priced. 'api': billed to a key.
  billing: varchar('billing', { length: 8 }).notNull().default('api'),
  ts: timestamp('ts').defaultNow().notNull(),
}, t => ({
  userTs: index('llm_usage_user_ts_idx').on(t.userId, t.ts),
}))

// TradingAgents (LangGraph) run record. One row per analyze invocation —
// captures inputs (symbol/date/config), terminal status, and token/cost
// telemetry. `resumedFrom` lets a re-run reference its parent. The partial
// index on status='running' is the hot lookup for the "is this user already
// running an agent?" check; the partial unique index makes that check hold
// under concurrent starts and resumes.
export const RUNNING_PER_SYMBOL_UQ = 'agent_runs_one_running_per_symbol_uq'

export const agentRuns = pgTable('agent_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  symbol: text('symbol').notNull(),
  tradeDate: date('trade_date').notNull(),
  config: jsonb('config').notNull(),
  status: text('status').notNull(),
  // Who asked: 'research', 'chat' or 'brief'. A brief's run proposes no order and sends no push of its own.
  origin: text('origin').notNull().default('research'),
  resumedFrom: uuid('resumed_from'),
  tokensIn: integer('tokens_in'),
  tokensOut: integer('tokens_out'),
  costUsd: numeric('cost_usd', { precision: 10, scale: 4 }),
  // Tokens run on a plan (Claude Code, Codex): counted, never priced or capped.
  planTokensIn: integer('plan_tokens_in'),
  planTokensOut: integer('plan_tokens_out'),
  // The agents the run used, { deep, fast } ids, so a resume uses the same ones.
  agents: jsonb('agents'),
  error: text('error'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  // Captured terminal AgentState (the four analyst reports + debate
  // histories + plans + final_trade_decision), written by the tee as the
  // run's audit record.
  finalState: jsonb('final_state'),
}, t => ({
  userSymbolDate: index('agent_runs_user_symbol_date_idx').on(t.userId, t.symbol, t.tradeDate),
  runningOnly: index('agent_runs_running_idx').on(t.status).where(sql`status = 'running'`),
  oneRunningPerSymbol: uniqueIndex(RUNNING_PER_SYMBOL_UQ).on(t.userId, t.symbol).where(sql`status = 'running'`),
}))

// Streamed messages from a run — analyst chatter, tool calls, debate turns,
// final verdicts. `seq` is monotonic per run so a resume can resume from the
// last seq. `kind` ∈ {'analyst','tool','debate','manager','trader','risk','status'}.
export const agentMessages = pgTable('agent_messages', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  runId: uuid('run_id').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  kind: text('kind').notNull(),
  node: text('node'),
  payload: jsonb('payload').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  unique: uniqueIndex('agent_messages_run_seq_uq').on(t.runId, t.seq),
}))

// Final trade decision for a run. One per run (UNIQUE on runId). `rating` ∈
// {'BUY','SELL','HOLD'}. `paperOrderId` is intentionally a plain nullable
// uuid with NO foreign-key constraint — the `paper_orders` table doesn't
// exist yet. A real FK will be added when paper_orders ships in a later
// migration.
export const agentDecisions = pgTable('agent_decisions', {
  id: uuid('id').defaultRandom().primaryKey(),
  runId: uuid('run_id').notNull().unique().references(() => agentRuns.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  symbol: text('symbol').notNull(),
  tradeDate: date('trade_date').notNull(),
  rating: text('rating').notNull(),
  confidence: integer('confidence'),
  rationale: text('rationale').notNull(),
  priceAtDecision: numeric('price_at_decision', { precision: 18, scale: 6 }),
  // No FK — paper_orders table not yet introduced. Will gain FK in a later migration.
  paperOrderId: uuid('paper_order_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  bySymbol: index('agent_decisions_user_symbol_idx').on(t.userId, t.symbol, t.createdAt),
}))

// Daily (or manual) portfolio value snapshot — the persistence layer behind
// the equity curve. `source` ∈ {'auto','manual'}: auto rows are written once
// per day when the portfolio page loads (idempotent), manual rows by the
// page's capture button. Totals are in `currency` (the aggregate
// base currency, e.g. MYR from Ghostfolio; null when the fallback resolver
// couldn't report one). `perAccount` mirrors FullPortfolio.accounts,
// `positions` is [{symbol, qty, price, value, currency}], and `resolver`
// preserves the raw live-resolver shape ({cash, total_value, positions})
// so historical rows stay comparable with resolvePortfolio() output.
export const portfolioSnapshots = pgTable('portfolio_snapshots', {
  id: uuid('id').defaultRandom().primaryKey(),
  capturedAt: timestamp('captured_at', { withTimezone: true }).notNull().defaultNow(),
  source: varchar('source', { length: 16 }).notNull().default('auto'),
  currency: varchar('currency', { length: 8 }),
  netWorth: numeric('net_worth', { precision: 18, scale: 2 }).notNull(),
  cash: numeric('cash', { precision: 18, scale: 2 }).notNull(),
  positionsValue: numeric('positions_value', { precision: 18, scale: 2 }).notNull(),
  perAccount: jsonb('per_account').notNull().default([]),
  positions: jsonb('positions').notNull().default([]),
  resolver: jsonb('resolver'),
}, t => ({
  byCapturedAt: index('portfolio_snapshots_captured_at_idx').on(t.capturedAt),
  oneAutoPerDay: uniqueIndex('portfolio_snapshots_auto_day_uq').on(sql`((${t.capturedAt} at time zone 'UTC')::date)`).where(sql`source = 'auto'`),
}))

// Equity curve for the INVESTMENTS layer (moomoo live positions), kept in its
// own table rather than sharing portfolio_snapshots with the NET WORTH layer.
// The two measure different things and must never be mixed; a separate table
// makes that structural instead of depending on every query remembering a
// filter. costBasis is stored alongside marketValue so a deposit or a new buy
// can be told apart from a price move — value change alone is not a return.
export const investmentSnapshots = pgTable('investment_snapshots', {
  id: uuid('id').defaultRandom().primaryKey(),
  capturedAt: timestamp('captured_at', { withTimezone: true }).notNull().defaultNow(),
  source: varchar('source', { length: 16 }).notNull().default('auto'),
  // Currency the totals below are denominated in (MOOMOO_REPORT_CURRENCY).
  reportingCurrency: varchar('reporting_currency', { length: 8 }).notNull(),
  marketValue: numeric('market_value', { precision: 18, scale: 2 }).notNull(),
  costBasis: numeric('cost_basis', { precision: 18, scale: 2 }).notNull(),
  unrealizedPl: numeric('unrealized_pl', { precision: 18, scale: 2 }).notNull(),
  dayChange: numeric('day_change', { precision: 18, scale: 2 }),
  dayChangePct: numeric('day_change_pct', { precision: 10, scale: 4 }),
  byCurrency: jsonb('by_currency').notNull().default([]),
  positions: jsonb('positions').notNull().default([]),
  accounts: jsonb('accounts').notNull().default([]),
}, t => ({
  byCapturedAt: index('investment_snapshots_captured_at_idx').on(t.capturedAt),
  oneAutoPerDay: uniqueIndex('investment_snapshots_auto_day_uq').on(sql`((${t.capturedAt} at time zone 'UTC')::date)`).where(sql`source = 'auto'`),
}))

// Ledger of every paper order the system places, regardless of origin.
// `source` ∈ {'agent_decision','chat','algo'}. `decisionId` links back to the
// agent decision that motivated the order (the FK agentDecisions.paperOrderId
// was reserved for). Inserts are best-effort at the placement sites — a
// ledger failure never fails the order itself. `raw` keeps the broker's
// place-order response for forensics.
export const paperOrders = pgTable('paper_orders', {
  id: uuid('id').defaultRandom().primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  source: varchar('source', { length: 16 }).notNull(),
  decisionId: uuid('decision_id').references(() => agentDecisions.id, { onDelete: 'set null' }),
  moomooOrderId: varchar('moomoo_order_id', { length: 64 }),
  accId: varchar('acc_id', { length: 32 }),
  symbol: varchar('symbol', { length: 32 }).notNull(),
  side: varchar('side', { length: 8 }).notNull(),
  qty: integer('qty').notNull(),
  price: numeric('price', { precision: 18, scale: 6 }),
  orderType: varchar('order_type', { length: 16 }),
  trdEnv: varchar('trd_env', { length: 16 }).notNull().default('SIMULATE'),
  status: varchar('status', { length: 32 }),
  raw: jsonb('raw'),
}, t => ({
  bySymbol: index('paper_orders_symbol_idx').on(t.symbol, t.createdAt),
}))

// Price alerts evaluated server-side by the Nitro scheduled task
// (server/tasks/alerts/evaluate.ts). `symbol` is canonical moomoo form
// (e.g. US.NVDA) — creation goes through resolveSymbol. `kind` ∈
// {'price_above','price_below','pct_move_day'}; for pct_move_day the
// threshold is a day-move percentage (abs). `status` ∈
// {'active','triggered','cancelled'}; triggered_at/triggered_price are set
// once when the condition first crosses. Single-user app — no user_id
// (same convention as algo_signals).
export const priceAlerts = pgTable('price_alerts', {
  id: uuid('id').defaultRandom().primaryKey(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  symbol: varchar('symbol', { length: 32 }).notNull(),
  kind: varchar('kind', { length: 16 }).notNull(),
  threshold: numeric('threshold', { precision: 18, scale: 6 }).notNull(),
  note: text('note'),
  status: varchar('status', { length: 16 }).notNull().default('active'),
  triggeredAt: timestamp('triggered_at'),
  triggeredPrice: numeric('triggered_price', { precision: 18, scale: 6 }),
}, t => ({
  // Hot path: the evaluation loop only ever loads active alerts.
  activeOnly: index('price_alerts_active_idx').on(t.status).where(sql`status = 'active'`),
}))

// Orders waiting for the owner's approval. A debate, the chat, the order
// ticket or an algo strategy (`source`) proposes one; nothing reaches the
// broker until it is approved on the Orders page. `status` ∈ {'pending',
// 'submitting','submitted','rejected','expired','failed'}: approval moves
// pending→submitting in one conditional UPDATE, so a double click cannot
// place twice, and the order is sent with remark `q:<id>` so a lost reply can
// be matched to the order it placed. Pending rows past `expiresAt` turn
// `expired` when the list is read. A null `accId` (paper only) lets the api
// pick the first paper account, as the algo scheduler does.
export const orderProposals = pgTable('order_proposals', {
  id: uuid('id').defaultRandom().primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull().default(sql`now() + interval '24 hours'`),
  source: varchar('source', { length: 16 }).notNull(),
  decisionId: uuid('decision_id').references(() => agentDecisions.id, { onDelete: 'set null' }),
  algoStrategyId: uuid('algo_strategy_id').references(() => algoStrategies.id, { onDelete: 'set null' }),
  accId: varchar('acc_id', { length: 32 }),
  trdEnv: varchar('trd_env', { length: 16 }).notNull(),
  symbol: varchar('symbol', { length: 32 }).notNull(),
  side: varchar('side', { length: 8 }).notNull(),
  qty: integer('qty').notNull(),
  orderType: varchar('order_type', { length: 24 }).notNull().default('NORMAL'),
  price: numeric('price', { precision: 18, scale: 6 }),
  triggerPrice: numeric('trigger_price', { precision: 18, scale: 6 }),
  trailType: varchar('trail_type', { length: 8 }),
  trailValue: numeric('trail_value', { precision: 18, scale: 6 }),
  trailSpread: numeric('trail_spread', { precision: 18, scale: 6 }),
  timeInForce: varchar('time_in_force', { length: 8 }).notNull().default('DAY'),
  session: varchar('session', { length: 16 }).notNull().default('RTH'),
  rationale: text('rationale'),
  status: varchar('status', { length: 16 }).notNull().default('pending'),
  moomooOrderId: varchar('moomoo_order_id', { length: 64 }),
  error: text('error'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  decisionReason: text('decision_reason'),
  // Set when approval claims the row; a row in submitting for longer than an
  // approval can take is stuck, and the Orders page can resolve it.
  claimedAt: timestamp('claimed_at', { withTimezone: true }),
}, t => ({
  pendingOnly: index('order_proposals_pending_idx').on(t.status, t.createdAt).where(sql`status = 'pending'`),
  byCreatedAt: index('order_proposals_created_at_idx').on(t.createdAt),
}))

// One row per deterministic valuation-engine invocation. `source` ∈
// {'chat','agent_run','screener'}: chat rows come from the GET /valuation
// router (behind the value_stock tool), agent_run rows from the per-run
// valuation injected into the LangGraph pipeline (`runId` links the run),
// screener rows from the watchlist sweep. Inserts are best-effort on the
// api side — a snapshot failure never fails the valuation itself. `result`
// keeps the full ValuationResult JSON (Decimals serialized as strings by
// pydantic) so analytics can replay the engine's view at decision
// time; the scalar columns are the hot filters.
export const valuationSnapshots = pgTable('valuation_snapshots', {
  id: uuid('id').defaultRandom().primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  symbol: varchar('symbol', { length: 32 }).notNull(),
  source: varchar('source', { length: 16 }).notNull(),
  runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
  fairValue: numeric('fair_value', { precision: 18, scale: 6 }),
  currentPrice: numeric('current_price', { precision: 18, scale: 6 }).notNull(),
  marginOfSafetyPct: numeric('margin_of_safety_pct', { precision: 10, scale: 6 }),
  dataQuality: varchar('data_quality', { length: 16 }).notNull(),
  vetoTriggered: boolean('veto_triggered').notNull().default(false),
  result: jsonb('result').notNull(),
}, t => ({
  // Latest snapshot for a symbol at/before a point in time.
  bySymbolCreated: index('valuation_snapshots_symbol_created_idx').on(t.symbol, t.createdAt),
}))

// Outbox for everything the server tells the user about: price alerts that
// fired, reminders that came due, research runs that finished. Producers
// insert with ON CONFLICT DO NOTHING on `dedupe_key` (`alert:<id>`,
// `reminder:<id>`, `run:<id>`), so a restart or a race never enqueues twice.
// The `notify:send` task drains `pending` rows. Each channel keeps its own
// status, so a failing push never resends an email that already went out.
// `status` ∈ {'pending','sent','failed','skipped'} is the roll-up of the two
// channel statuses; `next_attempt_at` is both the retry backoff and the
// sender's lease on a row it is working on.
export const notifications = pgTable('notifications', {
  id: uuid('id').defaultRandom().primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  kind: varchar('kind', { length: 16 }).notNull(),
  dedupeKey: varchar('dedupe_key', { length: 128 }).notNull().unique(),
  subject: text('subject').notNull(),
  bodyText: text('body_text').notNull(),
  bodyHtml: text('body_html').notNull(),
  // App path the push notification and email link open, e.g. /research/US.AAPL.
  url: text('url'),
  // Inline images (base64 PNG) the HTML body references by cid:. Rendered at enqueue.
  attachments: jsonb('attachments').$type<EmailAttachment[]>(),
  status: varchar('status', { length: 16 }).notNull().default('pending'),
  emailStatus: varchar('email_status', { length: 16 }).notNull().default('pending'),
  pushStatus: varchar('push_status', { length: 16 }).notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  lastError: text('last_error'),
  sentAt: timestamp('sent_at', { withTimezone: true }),
}, t => ({
  pendingDue: index('notifications_pending_idx').on(t.nextAttemptAt).where(sql`status = 'pending'`),
}))

// One-shot time-based reminders. `reminders:dispatch` flips due rows to
// 'sent' and enqueues their notification in one transaction. `status` ∈
// {'scheduled','sent','cancelled'}. Single-user app — no user_id.
export const reminders = pgTable('reminders', {
  id: uuid('id').defaultRandom().primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  message: text('message').notNull(),
  symbol: varchar('symbol', { length: 32 }),
  status: varchar('status', { length: 16 }).notNull().default('scheduled'),
  sentAt: timestamp('sent_at', { withTimezone: true }),
}, t => ({
  scheduledDue: index('reminders_scheduled_due_idx').on(t.dueAt).where(sql`status = 'scheduled'`),
}))

// Web Push subscriptions, one per browser/device that tapped "Enable push".
// A push service answering 404/410 means the subscription is gone; the
// sender deletes the row.
export const pushSubscriptions = pgTable('push_subscriptions', {
  id: uuid('id').defaultRandom().primaryKey(),
  endpoint: text('endpoint').notNull().unique(),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  userAgent: text('user_agent'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
})

export const briefs = pgTable('briefs', {
  id: uuid('id').defaultRandom().primaryKey(),
  slotKey: text('slot_key').notNull().unique(),
  kind: text('kind').$type<BriefKind>().notNull(),
  market: text('market').$type<Market>(),
  localDate: date('local_date').notNull(),
  dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  status: text('status').$type<BriefStatus>().notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  claimGeneration: integer('claim_generation').notNull().default(0),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  trigger: jsonb('trigger').$type<Record<string, unknown>>(),
  content: jsonb('content').$type<BriefContent>(),
  draft: jsonb('draft').$type<BriefDraft>(),
  // Not before: a morning brief is written early and held until the owner's chosen time.
  publishAt: timestamp('publish_at', { withTimezone: true }),
  // Debates still open by then are left out.
  publishBy: timestamp('publish_by', { withTimezone: true }),
  sources: jsonb('sources').$type<BriefSource[]>().notNull().default([]),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, t => ({
  due: index('briefs_due_idx').on(t.dueAt).where(sql`status in ('pending', 'running')`),
  checking: index('briefs_checking_idx').on(t.publishBy).where(sql`status = 'checking'`),
}))

/** Which debate each recommendation of a brief rests on. One row per symbol, so a retry never starts a second. */
export const briefResearch = pgTable('brief_research', {
  briefId: uuid('brief_id').notNull().references(() => briefs.id, { onDelete: 'cascade' }),
  symbol: varchar('symbol', { length: 32 }).notNull(),
  // Null until a debate exists, or when none could be started.
  runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
  // True when this brief started the run, which counts toward the daily limit.
  started: boolean('started').notNull().default(false),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  pk: primaryKey({ columns: [t.briefId, t.symbol] }),
  startedIdx: index('brief_research_started_idx').on(t.createdAt).where(sql`started`),
}))

/** Stocks outside the portfolio that passed the daily screen, best first by score. */
export const ideaCandidates = pgTable('idea_candidates', {
  screenedOn: date('screened_on').notNull(),
  symbol: varchar('symbol', { length: 32 }).notNull(),
  name: text('name').notNull(),
  score: doublePrecision('score').notNull(),
  facts: jsonb('facts').$type<Record<string, number | string | null>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  pk: primaryKey({ columns: [t.screenedOn, t.symbol] }),
}))

export const evidence = pgTable('evidence', {
  id: uuid('id').defaultRandom().primaryKey(),
  fingerprint: text('fingerprint').notNull().unique(),
  title: text('title').notNull(),
  url: text('url').notNull(),
  publisher: text('publisher'),
  kind: text('kind').$type<BriefSource['kind']>().notNull(),
  symbols: jsonb('symbols').$type<string[]>().notNull().default([]),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  excerpt: text('excerpt'),
})

export const adviceCalls = pgTable('advice_calls', {
  id: uuid('id').defaultRandom().primaryKey(),
  briefId: uuid('brief_id').notNull().references(() => briefs.id, { onDelete: 'cascade' }),
  symbol: varchar('symbol', { length: 32 }).notNull(),
  action: text('action').$type<CallAction>().notNull(),
  confidence: integer('confidence').notNull(),
  reason: text('reason').notNull(),
  invalidation: text('invalidation').notNull(),
  priceAtCall: numeric('price_at_call', { mode: 'number' }),
  currency: text('currency'),
  benchmarkSymbol: text('benchmark_symbol'),
  benchmarkAtCall: numeric('benchmark_at_call', { mode: 'number' }),
  qty: numeric('qty', { mode: 'number' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  supersededAt: timestamp('superseded_at', { withTimezone: true }),
  proposalId: uuid('proposal_id').references(() => orderProposals.id, { onDelete: 'set null' }),
  ownerResponse: text('owner_response').$type<OwnerResponse>(),
}, t => ({
  open: uniqueIndex('advice_calls_open_idx').on(t.symbol).where(sql`superseded_at is null`),
}))

export const adviceGrades = pgTable('advice_grades', {
  callId: uuid('call_id').notNull().references(() => adviceCalls.id, { onDelete: 'cascade' }),
  horizon: integer('horizon').$type<CallHorizon>().notNull(),
  gradedOn: date('graded_on').notNull(),
  symbolReturnPct: numeric('symbol_return_pct', { mode: 'number' }).notNull(),
  benchmarkReturnPct: numeric('benchmark_return_pct', { mode: 'number' }).notNull(),
  outcome: text('outcome').$type<CallOutcome>().notNull(),
  /** What a share cost at the close the return starts from, before later splits and dividends. */
  entryPrice: numeric('entry_price', { mode: 'number' }),
}, t => ({
  pk: primaryKey({ columns: [t.callId, t.horizon] }),
}))
