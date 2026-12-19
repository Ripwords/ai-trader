# Weekend brief

The owner asked: "weekends without active markets should brief about local and global news", with stock recommendations still available at weekends.

## Rules

- A morning brief whose local date is a Saturday or Sunday is a weekend brief. That covers scheduled briefs and ones the owner starts. The other kinds do not change. No new brief kind, setting, database table or job.
- The news comes first: what happened at home and in the world. Company news about a holding follows when there is any.
- Recommendations, agents debates, the one new idea, the general view, holds, no views and queued orders work exactly as on a weekday.
- General news qualifies on its own importance. It does not need a link to a holding. Its meaning says what it changes for the owner's money, savings, currency or living costs when the sources support that, and otherwise what it changes for people in plain words. Never force a link to a stock. Leave out sport, celebrity, crime without wider effect and human interest.
- Prices have not moved since the last session. The figures line says "Last session". Friday's market moves are background: they lead only when they are the biggest news and the last brief did not already say so.

## Sources

Public RSS feeds, read at writing time. No key, no personal data in the request.

| Area | Feeds |
|---|---|
| Local, Malaysia | Malay Mail Malaysia and Money, New Straits Times, Free Malaysia Today |
| Global | BBC World and Business, CNA World, Al Jazeera |

- Local means the country of the owner's timezone. Only Malaysia has a list today. Elsewhere there is no local section and the gaps do not complain about it.
- Only stories from the last 48 hours count. A story with no date is dropped.
- One failed feed is tolerated silently when another for that area answered. When all of an area fail, the gaps say so.
- The same story in several feeds counts as more prominent, and the evidence book already merges copies.

## Content

A development may carry `area`: `local`, `global` or `holdings`. Weekend briefs must set it, others leave it out, and stored briefs without it stay valid. At most 6 developments in a weekend brief: up to 3 local, 3 global and 2 holdings. Other briefs keep the limit of 4.

On the page and in the email a weekend brief groups them under the country's name, "World" and "Your holdings", in that order, each shown only when it has stories. Other briefs keep "What happened".

A headline is not evidence for a call: local and global stories never count as a source that supports one unless they name the company.
