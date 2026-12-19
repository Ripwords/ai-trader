# Debate-backed recommendations and new ideas

The owner asked for two things after using the short brief:

1. "Any recommendation above 50% confidence should be accompanied by an agents run or be dropped completely."
2. "The brief shouldn't just include stuff from my tickers' list but also include things I'm not watching or don't own, sort of like a recommendation."

## Rules

- A recommendation is a buy, add, trim or sell. Every one in a published brief rests on a finished agents debate that agrees with it. At 50% confidence or less it is not strong enough to be a recommendation and is dropped without a debate.
- Holds and no views need no debate. A dropped call on a holding becomes `no_view` with the reason in plain words. A dropped idea disappears. Dropped calls stay out of the headline, summary, watch list, email, push, grading and orders.
- A debate counts when it is the newest complete one for the symbol, finished at most 7 days ago, and has a decision. Never look further back for a more agreeable one.

| Action | Rating after the valuation check | Owner verdict |
|---|---|---|
| buy, add | buy or strong-buy | add |
| trim | reduce or sell | trim or sell |
| sell | sell | sell |

  A sell whose debate only backs a trim becomes a trim when a trim is possible (`PositionFacts.trimShares`), else it is dropped. The debate's own confidence covers 7 trading days and is not used.

## Stages

1. **Write.** As today, then the recommendations without a counting debate are listed. None: publish. Otherwise the brief is stored as a draft with status `checking`, and its lease is released so that other briefs can run.
2. **Check.** Every minute: reconcile the runs, start the next debate when none of the app's debates is running, and publish when every recommendation is settled or `publish_by` has passed. Never before `publish_at`.
3. **Publish.** Filter, then content, calls, order jobs and notification in one transaction, as today.

- New debates per brief: morning 3 (one kept for a new idea when there is one), event 1, others 0: those only reuse. At most 5 started per day in the owner's timezone. Highest confidence first.
- A morning brief is written 45 minutes before the owner's chosen time, published at that time. A brief run by hand publishes as soon as it is settled, at most 45 minutes later. An event brief waits at most 20 minutes.
- One debate runs at a time, across the whole app.
- A failed, cancelled or late debate drops its call and never fails the brief. A run already in progress for the symbol is used, whoever started it. An expired brief never cancels a run. After a restart a lost run is not started again for the same brief.
- A run started for a brief creates no order proposal and sends no push of its own.

## General view

Every kind of brief asks for two or three ranked next steps in the same answer as the calls. Each entry in `options` has a listing from the evidence or a null `symbol`, `text` of at most 35 words and 260 characters, and `sourceIds`. The last covers the portfolio and has a null symbol. Use the holding’s weight, a plan target or the monthly contribution where known. Give a concrete trigger for waiting. The usual source, listing, price and link checks apply. Advice is allowed here. Return errors once and discard individual options that still fail.

At publication, a surviving buy, add, trim or sell rules out a general view. Otherwise choose the first usable option. Skip a listing rejected by a completed debate and skip advice to trade it in the text of any option. A listing at 50% confidence or less is eligible. Set `unchecked: true` only if the named listing had a call that needed a check and no decision was available in time.

The private draft also carries a step built from the planning summary in case the analyst fails or no option works. Use the most negative drift in percentage points and include the monthly contribution only if set. If all targets are met, keep contributions aligned with the plan. With no usable targets there is no plan step.

Only the selected step and its citations reach published content as `general`. Old drafts and published briefs may lack these fields. The page and email show the step alongside the morning screen result and explain that no order is queued. Push stays unchanged. A general view never enters the calls table, grading, debates or orders.

## New ideas

- At minute 25 of each hour, check whether the last successful screen was at or after the most recent 21:25 UTC. If so, stop. Otherwise try up to three times for that night, including on the first day. Record each attempt before fetching data, alongside the last success. The brief reads the last successful list and never runs a screen itself.
- Get names from Yahoo's undervalued large caps, undervalued growth, growth technology and the first 200 rows of most active stocks. Activity, daily moves and 52-week lows have no weight.
- Require US-listed common stock on a main exchange, market value of at least US$5bn, price of at least US$5, average daily turnover of at least US$20m, 24 months of trading and positive trailing earnings. Exclude duplicate share classes of holdings.
- Read fundamentals for up to 160 distinct eligible names, taking turns across the four lists. Space requests one second apart. Retry the first HTTP 429 after five seconds. Stop on a second 429 or after eight minutes. Skip individual failed detail reads. If more than a third fail or a screen page is incomplete, keep the last successful list.
- Require positive free cash flow, usable valuation figures and a known sector. Exclude bank ADRs, Energy and Basic Materials. A year of peak commodity prices can flatter both profitability and value. Apply the same filters to news leads.
- Rank each measure within the sector, using all qualifying stocks when fewer than five qualify in that sector. Each percentile is the fraction of other measured peers beaten, with half credit for ties. A lone observation scores 0.5 and a missing measure scores 0.25.
- Average the measures within each component. Quality (40%) uses return on assets, operating margin and lower debt to equity. Valuation (30%) uses forward earnings yield, falling back to trailing when unavailable, and free cash flow yield. A non-USD cash flow has no comparable yield. Estimate revisions (30%) cover 30 and 90 days.
- Keep up to 15 stocks, at most three per sector. Save the sector and score with the figures. A stock found only in news has no peer score.
- Left out: holdings in any account, a name recommended in the last 30 days, one whose debate in the last 60 days did not end in buy, one whose order the owner rejected in the last 180 days.
- The analyst may propose at most one buy of a stock the owner does not hold, morning briefs only, from the list or from news it followed up, and only if it passes the same hard filters. None is a normal answer. It says what the stock adds next to what the owner already holds.
- The brief says when nothing passed, and says something different when the screen could not be read.

Not built: funds as ideas, other markets, insider filings, moomoo's filter, a supply-chain graph.
