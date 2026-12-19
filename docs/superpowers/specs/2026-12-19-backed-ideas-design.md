# Debate-backed recommendations and new ideas

The owner asked for two things after using the short brief:

1. "Any recommendation above 50% confidence should be accompanied by an agents run or be dropped completely."
2. "The brief shouldn't just include stuff from my tickers' list but also include things I'm not watching or don't own, sort of like a recommendation."

## Rules

- A recommendation is a buy, add, trim or sell. Every one in a published brief rests on a finished agents debate that agrees with it. At 50% confidence or less it is not strong enough to be a recommendation and is dropped without a debate.
- Holds and no views need no debate. A dropped call on a holding becomes `no_view` with the reason in plain words. A dropped idea disappears. Nothing dropped may remain in the headline, summary, watch list, email, push, grading or orders.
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

## New ideas

- Once a day after the US close, code screens US-listed common stocks outside the portfolio with Yahoo's predefined screens (undervalued large caps, undervalued growth, growth technology), filters and ranks them, and keeps the best 15. The brief reads that list; it never screens by itself.
- Hard filters: market value at least US$5bn, price at least US$5, average daily turnover at least US$20m, listed for 24 months, common stock on a main US exchange, positive trailing earnings and free cash flow, usable valuation figures. No ADR of a bank, no duplicate share class of a holding.
- Rank: quality 40%, valuation 30%, estimate revisions over 30 and 90 days 30%. Day gainers, trending and 52-week lows are not signals.
- Left out: holdings in any account, a name recommended in the last 30 days, one whose debate in the last 60 days did not end in buy, one whose order the owner rejected in the last 180 days.
- The analyst may propose at most one buy of a stock the owner does not hold, morning briefs only, from the list or from news it followed up, and only if it passes the same hard filters. None is a normal answer. It says what the stock adds next to what the owner already holds.
- The brief says when nothing passed, and says something different when the screen could not be read.

Not built: funds as ideas, other markets, insider filings, moomoo's filter, a supply-chain graph.
