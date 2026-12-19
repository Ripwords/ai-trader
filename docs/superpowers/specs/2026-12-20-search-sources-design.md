# Search sources

The owner's Tavily plan (1,000 searches a month) was 80% used. They asked: Tavily only for web searches they ask for in chat, kept to finance, economy, investing and money tools, with a confirmation for anything else. "The rest uses Yahoo Finance."

## Who uses what

| Need | Source |
|---|---|
| `search_web` in chat, and the management search of a research dossier the owner asked for | Tavily, then Brave if it fails |
| News on a stock (briefs, agents debates, dossiers, `news_pulse`) | Yahoo Finance, by symbol |
| Market news: US | Yahoo Finance topics: stock market today, Treasury yields, Federal Reserve, inflation data. The index feeds are mostly stock picks |
| Market news: HK, CN, JP | Yahoo Finance, by index symbol and short topic |
| Market news: Malaysia | The Malay Mail Money feed in `headlines.ts`. Yahoo has nothing on it |
| Market news: Singapore | Yahoo short topic. Often empty, which is an answer and not a gap |
| Sector and peer news | Yahoo Finance, by peer symbol or a topic of at most three words |
| Follow-up searches by the brief analyst | Yahoo Finance, by symbol or short topic |

Background news falls back to a web search, Brave first and then Tavily, so the owner's chat allowance is the last one used. (The owner asked for a fallback on 2026-12-20; the first version of this design had none.)

- It runs when Yahoo, or the Malay Mail feed, fails, and when a stock has no story from the last 30 days. An empty sector, peer or market topic is an answer and does not fall back.
- At most 30 fallback searches in a Malaysia calendar day across the app, counted in shared storage so a restart does not reset it. Past that, or when both providers fail, the gap is reported as it is today.
- A repeated fallback within 15 minutes uses the stored answer and does not count.

Yahoo's search answers a symbol, a company name or a short topic ("Federal Reserve", "US stock market today", "Hang Seng"). It returns nothing for a long query. Its RSS feed answers a symbol with up to 20 stories, each with a direct link and a summary.

## The chat guard

`search_web` takes a `topic`: `finance`, `economy`, `investing`, `money_tools` (brokers, banks, budgeting or trading software, this app) or `other`. The model picks it and uses `other` when unsure. World or company news with a plain economic or market effect is `economy`.

- The four money topics search at once.
- `other` does not search. The tool returns `needs_confirmation` with the query. The chat shows a card naming the query, with a button that sends "Yes, search the web for: <query>". The search runs only when the owner's newest message contains that phrase with that query, the way live orders are confirmed. It confirms one query once.
- At most 3 web searches for one message from the owner.
