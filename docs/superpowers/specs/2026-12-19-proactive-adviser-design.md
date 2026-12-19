# Proactive adviser: design

Approved by the owner in chat on 2026-12-19 ("go with ur picks").

## Intent

The app answers well when asked but never starts anything. It should watch the markets the owner is in, read past the headlines, and say what matters for their portfolio and net worth, each morning and around each session. It should learn which of its calls work and which the owner acts on, and choose its own tools.

## Goals

1. A brief every morning at the owner's local time, plus one after the open, at midday and after the close of each market they hold.
2. Each brief separates fact from reading: evidence level, meaning, counterpoint and sources for every development; an action, reason and invalidation for every call.
3. Checks between briefs that speak up when something material happens to a holding.
4. A scorecard that grades every call with arithmetic and feeds the record into later briefs.
5. Fewer chat tools, chosen by the agent without the owner knowing their names.

## Non-goals and anti-goals

- No order is ever placed without approval. A brief may only add to the approval queue.
- No AI-written reflections. They were removed on 2026-09-26 as noisy and costly, and must not return.
- No multi-user support. One owner, with any IANA timezone.
- No cloud agent sessions. Claude Code and Codex engines stay local-only.
- Never present missing data as "nothing happened".

## Approaches

Three Codex researchers, who did not see the first draft, each compared three options. The orchestrator checked their repo claims against the code and judged them with the draft.

| Area | Chosen | Not chosen |
|---|---|---|
| Engine | Nitro planner with durable slots in Postgres | Inline polling: crashes lose work. Dedicated Python scheduler: too much memory for a 3.7 GB server. |
| Insight | Stored evidence plus one analyst per brief | Single-pass digest: repeats stories and cannot tell new from old. Multi-agent for every brief: about 4x the cost. |
| Learning | Arithmetic scorecard | Preferences only: cannot tell when its advice is bad. Predictive model: overfits sparse calls. LLM reflections: already removed. |

Taken from the research: fenced claims, one background brief at a time, evidence with first-seen times, a separate `no_view`, longer horizons, a minimum sample of 30, per-market benchmarks, and proposal-only tool access.

Deferred as too heavy for a first release: full shadow portfolios and an investment ledger, a supplier and customer relationship graph, options and futures positioning data, and spend reservations.

Corrected from the first draft: grading on 7 days contradicts the owner mandate, which judges over years.

## Contract

`apps/web/types/briefs.ts` holds the shared types. Workers do not change it without telling the orchestrator.

### Tables (migration 0015)

- `briefs`: id, slot_key unique, kind, market, local_date, due_at, status, attempts, claim_generation, lease_until, trigger jsonb, content jsonb, sources jsonb, error, created_at, started_at, finished_at.
- `evidence`: id, fingerprint unique, title, url, publisher, kind, symbols, published_at, first_seen_at, last_seen_at, excerpt.
- `advice_calls`: id, brief_id (cascade), symbol, action, confidence, reason, invalidation, price_at_call, currency, benchmark_symbol, benchmark_at_call, qty, created_at, superseded_at, proposal_id (set null), owner_response.
- `advice_grades`: call_id (cascade), horizon, graded_on, symbol_return_pct, benchmark_return_pct, outcome. Primary key (call_id, horizon).
- `order_proposals.decision_reason`: optional text given on rejection.

### Scheduling

- `briefs:run` ticks each minute. It plans due slots, inserts them with ON CONFLICT DO NOTHING, and claims one. Only one brief runs at a time across the process, and a claim is refused while another unexpired lease exists.
- A claim increments `claim_generation`. Finishing requires the same generation, so an abandoned run cannot publish. The brief, its calls and its outbox row commit in one transaction.
- Open and midday slots expire 45 minutes after they are due, close slots after 6 hours, morning after 4 hours. Expired slots are recorded as `skipped`. Two attempts, then `failed`.
- Session times live in the exchange's zone. Open is due 20 minutes after the open, because free quotes lag 15 minutes. Midday is the start of the lunch break, or the midpoint when there is none. Close is due 20 minutes after the close.
- Weekends produce no market slots. Holidays are detected when the slot runs: if the market index's latest quote is not from that exchange date, the slot is `skipped`. If the index cannot be read, the brief runs and says so in `gaps`. Early closes are not modelled: that day's close brief arrives at the normal time.
- A local morning time that does not exist moves to the first valid minute. One that occurs twice uses the first.
- Markets due in the same minute run one after another, oldest first.

### Events between briefs

Checked every 5 minutes while a held market is open, from live quotes, with no model call unless a trigger fires:

- A holding moves at least 2 times its 60-day daily volatility **and** moves the investments total by at least 0.25%.
- The investments total is down at least 1.5% on the day.
- A new SEC filing of type 8-K, 10-Q, 10-K or 6-K appears for a holding.

Each trigger fires once per symbol per day. At most 3 event briefs a day; later ones are left for the next scheduled brief. Stale quotes never trigger.

### Evidence and analysis

- Gathered by code: holdings, plan, prices, movers, news, SEC filings, earnings dates and surprises, Federal Reserve releases, earlier open calls and the scorecard. Every failed read becomes a gap.
- Fetched text is untrusted data. It is delimited, and the analyst has no trading, alert, watchlist, planning-write or algo tools. Engine web search is off.
- One analyst may call read-only tools to dig further, then returns `briefContentSchema`.
- Validation rejects unknown source ids and unknown symbols. The app supplies prices, currencies and links; the model never does. One repair attempt, then a plain brief built from data alone.
- The morning brief gives a call or `no_view` on every holding. Other kinds report only what changed.

### Grading

- Horizons are 20, 63 and 126 trading sessions. The 126-session grade is the verdict.
- The benchmark follows the listing: US SPY, HK 2800.HK, SG ES3.SI, MY 0820EA.KL, CN 510300.SS, JP 1306.T.
- buy/add: right when the excess return is above +2 pp, wrong below -2 pp, otherwise flat. trim/sell: the reverse. hold: wrong only when it trails by more than 10 pp, right when it leads or matches within 2 pp, otherwise flat.
- Prices are adjusted daily closes in the security's own currency. A missing price leaves the call ungraded. An unfinished horizon is never graded.
- Repeating the same action on a symbol does not open a new call. A changed action supersedes the old call, which still gets graded.
- The scorecard also states what following each sized call was worth against doing nothing.
- No rate is shown under 30 final verdicts.
- `owner_response`: approved or rejected follows the proposal; an expired proposal is `ignored`, which is weak evidence and is labelled so.

### Orders

With `queueOrders` on, trim and sell calls on held, unlocked shares may be queued. Buy and add calls are queued only when a completed debate for that symbol, no more than 7 days old, also rates it a buy. Otherwise at most one debate a day is started for the strongest such call. Buys are sized by the contribution plan and capped by available cash; they are never a fixed amount when a plan exists. Account and environment come from Settings → Trading.

### Snapshots

`portfolio:snapshot` records both daily snapshots on a schedule, through the function the portfolio page uses.

### Existing defects to fix

- `owner-context.ts` reports total net worth as investable, including locked holdings.
- `opend.py` replaces a missing quote time with the current time, so stale prices look fresh.
- `yahoo.ts` returns an empty insider list on an error, so a failed read looks like no activity.

## Work split

Workers never commit. The orchestrator reviews and commits each unit.

| Unit | Worker | Owns |
|---|---|---|
| 1. Core: tables, calendar, slots, store, settings, grading, snapshot task | Codex | `db/`, `server/lib/briefs/{calendar,slots,store,settings,scorecard}.ts`, `server/tasks/` |
| 2. Existing defects | Codex | the three files above and their callers |
| 3. Analyst: gathering, prompt, validation, running | Claude | `server/lib/briefs/{gather,evidence,analyse,validate,run}.ts`, prompt and job registration |
| 4. Tool merges | Codex, from the audited plan | `server/llm/`, chat cards |
| 5. Events and orders | Codex | `server/lib/briefs/{events,orders}.ts` |
| 6. Pages, settings, delivery, manual | Claude | `app/`, API routes, notifications, README |
| Reviews | Codex reviews Claude, Claude reviews Codex | findings |

## Done when

- With a fake clock, a week in three owner timezones including a daylight-saving change yields exactly the expected slots, and a restart duplicates none.
- A brief runs end to end in the real app, is viewable, and is delivered through the outbox.
- A call with a source or symbol that was not gathered is rejected by validation.
- A run whose lease expired cannot publish, shown by a test that kills it midway.
- Grading is reproduced by hand for a right, a wrong and a flat call.
- Every old chat still renders after the tool merges.
- Unit tests and typecheck pass, and the README describes all of it.
