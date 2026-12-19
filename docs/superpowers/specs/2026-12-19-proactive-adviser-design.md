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

| Learning | Trade-off |
|---|---|
| **Scorecard (chosen)** | Cheap and hard to fool. Needs weeks of calls before it says much. |
| Preferences only | Simpler, but cannot tell when its advice is bad. |
| LLM reflections | Already tried and removed. |

| Scheduling | Trade-off |
|---|---|
| **Nitro minute task plus a slots table (chosen)** | Reuses the heartbeat and guarded tick. Survives restarts. |
| Separate cron container | Another service on a 3.7 GB server. |
| Cron expressions per slot | Cannot follow daylight saving in several zones. |

## Contract

`apps/web/types/briefs.ts` holds the shared types. Workers must not change it without telling the orchestrator.

### Tables (migration 0015)

- `briefs`: id, kind, market, local_date, due_at, status, attempts, lease_until, content jsonb, sources jsonb, error, created_at, started_at, finished_at. `slot_key` is text, unique, `<kind>:<market or ALL>:<local_date>`.
- `advice_calls`: id, brief_id (cascade), symbol, action, confidence, reason, invalidation, price_at_call, benchmark_symbol, benchmark_at_call, created_at, grade_after (date), graded_at, symbol_return_pct, benchmark_return_pct, outcome, owner_response, proposal_id (set null).

### Scheduling

- `briefs:run` ticks each minute. It computes due slots, inserts them with ON CONFLICT DO NOTHING, then claims one with a conditional UPDATE and a lease.
- A slot found more than 90 minutes late is recorded as `skipped`, so a restart does not send stale briefs. A morning brief has 4 hours.
- Two attempts at most, then `failed`.
- Session times live in the exchange's own zone, so daylight saving is handled by the zone. The open brief is due 20 minutes after the open because free quotes lag 15 minutes; midday is halfway between open and close; the close brief is due 20 minutes after the close.
- Weekends never produce market slots. Holidays are detected when the slot runs: if the market index's latest quote is not from that exchange date, the slot is `skipped`. If the index cannot be read, the brief runs and says so in `gaps`.

### Grading

- Horizon: 7 trading days, benchmark SPY, matching `CONFIDENCE_HORIZON_DAYS` and the rules in `types/agents.ts`.
- buy/add: right when the excess return is above +0.5 pp, wrong below -0.5 pp, otherwise flat. trim/sell: the reverse. hold: right within 1 pp either way, otherwise wrong.
- Both prices come from daily closes in each security's own currency. A missing price leaves the call ungraded; it is never guessed.
- The scorecard reports counts with every rate and gives no rate under 10 graded calls.
- `owner_response`: approved or rejected follows the linked proposal; an expired proposal is ignored.

### Orders

With `queueOrders` on, trim and sell calls on held shares may be queued. Buy and add calls are queued only when backed by a completed debate for that symbol no more than 7 days old that also rates it a buy. Otherwise at most one debate a day is started for the strongest such call. Account, environment and size come from Settings → Trading.

### Snapshots

`portfolio:snapshot` records both daily snapshots on a schedule through the same function the portfolio page uses, so history has no holes on days the page stays closed.

## Work split

| Unit | Worker | Owns |
|---|---|---|
| Tool audit | Codex, read-only | report |
| Core: tables, calendar, slots, store, settings, grading, snapshot task | Codex | `db/`, `server/lib/briefs/{calendar,slots,store,settings,scorecard}.ts`, `server/tasks/` |
| Analyst: gathering, prompt, validation, order rules | Claude | `server/lib/briefs/{gather,analyse,validate,run,orders}.ts`, prompt and job registration |
| Tool merges | Codex, from the audited plan | `server/llm/`, chat cards |
| Brief pages, settings, delivery, between-brief checks | Claude | `app/`, API routes, notifications |
| Review of each Claude unit | Codex | findings |
| Review of each Codex unit | Claude | findings |

## Done when

- With a fake clock, a week in three owner timezones including a daylight-saving change yields exactly the expected slots, and a restart duplicates none.
- A brief runs end to end in the real app, is viewable, and is delivered through the outbox.
- A call with a source or symbol that was not gathered is rejected by validation.
- Grading is reproduced by hand for a right, a wrong and a flat call.
- Every old chat still renders after the tool merges.
- Unit tests and typecheck pass, and the README describes all of it.
