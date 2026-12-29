# ai-trader operator manual

Everything ai-trader does, how to set it up, and the rules it follows. For the overview, see the [README](../README.md).

**Current end-to-end flow:**

- Log in (single password), see your moomoo watchlist in the sidebar — or in the
  navigation drawer on a phone, where the same rail (watchlist + past
  conversations) moves behind the ☰ button.
- Ask `show NVDA daily` → real candlestick chart inline.
- Ask `what's on my watchlist?` → list pulled from your real moomoo account.
- Ask `add US.AAPL to my watchlist` / `remove US.NVDA` → mutates moomoo's watchlist, and the sidebar reloads when the reply finishes. A rejected add (for example a code without its market prefix) shows the reason above the list and leaves the list in place.
- Ask `any news on NVDA?` → stock, market and peer news from Yahoo Finance.
- Ask `show me my portfolio` → real positions + cash from your paper or live moomoo account; Ghostfolio MCP can add tracker/reconciliation context when configured.
- Ask for a full ticker analysis → TradingAgents runs analysts, bull/bear debate, risk review, and a portfolio-manager verdict.
- Ask `should I buy NVDA?` or `which of these should I add to?` → before the assistant recommends buying or adding to a stock, it gets a debate verdict for that ticker without being asked (see [Debate before a buy](#debate-before-a-buy)).
- Ask `notify me when NVDA hits 150` or `remind me to check NVDA earnings on Friday 9am` → an email and a push notification when it fires (see [Notifications & reminders](#notifications--reminders)).
- Open `/briefs` for what changed for your holdings, what it means, which calls need a decision and at most one new idea a morning, written every morning and around each market session (see [Briefs](#briefs)).
- Open `/orders` to see every working order across your moomoo accounts and cancel one, place a new order from the order ticket, or approve the orders that briefs, debates, the chat, algo strategies and the ticket put in the queue (see [Orders](#orders)).
- Manage paper algo strategies from `/algo`; scheduler order placement is paper-only. **go live (paper)** stays disabled until the strategy is saved and its latest backtest clears the blocking checks, and the reason is printed under the button. Saving a change to anything but the name discards the backtest on screen, because it was run on the old code or settings; run a new one before going live. The gate is in the page only: the api does not check backtests. A failed go-live, stop, or kill-switch request shows its error next to the control. Passing checks fold into one "all N checks passed" line. Below 1024px the strategy assistant opens from the **chat** button as a side panel (Esc closes it); order ids sit under **technical details** in the signals table.

## Prereqs

- Docker Desktop (or compose v2)
- moomoo OpenD installed on the host machine and **logged in**, listening on `127.0.0.1:11111`
- A model to run the assistant on, either or both of:
  - an API key for an online provider (Anthropic, OpenAI, Google, DeepSeek or OpenRouter), or
  - a Claude plan (for Claude Code) or a ChatGPT plan (for Codex).

  You set these up in the app under Settings, not in `.env`.
- Optional Tavily and Brave API keys: they run the web searches you ask for in chat and the management section of a deep dive, and back up the news when Yahoo Finance has none. Yahoo Finance and Malay Mail need no key.

## First run

```sh
cp .env.example .env
# Edit .env:
#   APP_PASSWORD       — what you type to log in (anything)
#   SESSION_SECRET     — at least 32 random bytes; changing it signs everyone out
#   INTERNAL_BEARER    — used between Nuxt and FastAPI; generate with `openssl rand -base64 32`
#   ENCRYPTION_KEY     — encrypts stored provider keys; generate with `openssl rand -base64 32`
#   RUNNER_SECRET      — lets web and api use the agent runner (Claude Code, Codex);
#                        generate with `openssl rand -base64 32`. Leave it empty to use API keys only.
#   The web service refuses to start while INTERNAL_BEARER or ENCRYPTION_KEY is
#   the `change-me…` example value or shorter than 32 characters.
#   TAVILY_API_KEY     — tvly-… key, first choice for chat web searches (optional)
#   BRAVE_API_KEY      — first choice for the news backup, backup for chat (optional)
#   SEARCH_PROVIDER    — chat's first choice: tavily by default, or brave
#   SEC_USER_AGENT     — "<app> <email>" sent to SEC EDGAR for earnings releases (has a default)
#   POSTGRES_PORT      — host port for postgres (default 5432; override if 5432 is taken)
#   RESEND_*, VAPID_*  — email and push for alerts/reminders (optional; see Notifications & reminders)

docker compose up -d --build
open http://localhost:3000
```

Sign in with `APP_PASSWORD` and open **Settings**. Add an API key or sign in to Claude Code or Codex, then add an agent (see [Models and agents](#models-and-agents)). Then type `Show me NVDA daily` in the chat box. The empty chat also offers four opening prompts drawn from your watchlist, holdings, and recently triggered alerts; they redraw on every new chat and fall back to a static set when nothing is configured yet.

If the chat says "No agent is set up", nothing has been saved in Settings yet. The link under the chat box goes there.

A sign-in lasts 30 days, then the app asks for the password again. After 10 wrong passwords from one address in 15 minutes, login answers 429 until the window passes. The count lives in memory and resets when the web container restarts. Behind a reverse proxy every visitor shares the proxy's address, so the limit applies to everyone at once. The session cookie is marked `Secure` when the request arrived over https (directly or with `X-Forwarded-Proto: https`); set `SESSION_COOKIE_SECURE=true` or `false` in `.env` to force it.

## Models and agents

Settings → **models** (`/settings`) holds the LLM configuration. You can also reach it from the `agent · …` badge in the header on wide screens, or the agent line at the foot of the menu drawer on phones. Nothing about models lives in `.env` except `ENCRYPTION_KEY` and `RUNNER_SECRET`.

The page has five sections: **API keys**, **spending limit**, **subscriptions**, **agents** and **jobs**.

### API keys

- **Providers.** Add as many as you like from the online providers: Anthropic, OpenAI, Google, DeepSeek and OpenRouter. Local model servers such as Ollama are not supported. Each provider uses its public endpoint unless you switch on **Override base URL**, for example to route through a company proxy. An override must be an `https://` URL on a public host: `localhost`, private, loopback and link-local addresses, bare container names such as `api`, and `.local` or `.internal` hosts are rejected. For models none of these host directly, use OpenRouter.
- **Keys.** A key is encrypted with AES-256-GCM under `ENCRYPTION_KEY` before it is stored. The page shows only its last four characters. Editing a provider with the key field blank keeps the stored key, unless you change the base URL or switch the override off. Then the key field is required, so a stored key is never sent to a host it was not entered for. Changing or losing `ENCRYPTION_KEY` makes stored keys unreadable, so re-enter them if you rotate it. Until you do, chat, **test connection** and research runs report that the stored key can't be decrypted and point you to Settings.
- **Test connection.** Lists the provider's models. To check a particular model, use **test** on an agent that runs it.
- **Removing a provider.** Blocked while an agent uses it. Point the agent at another provider first.
- **Upgrading from `LLM_MODEL` env vars.** On first start with an empty provider table, the web service imports `LLM_MODEL`, `LLM_MODEL_QUICK` and the matching `*_API_KEY` from its environment and logs `[llm] imported …`. It runs once. After that the env vars are ignored and can be deleted.

### Subscriptions: Claude Code and Codex

Agents can run on Claude Code (your Claude plan) or Codex (your ChatGPT plan) instead of an API key. Both run in the `runner` container. It needs `RUNNER_SECRET` set in `.env`. If the runner is not running, this section says so.

- **Claude Code.** On any computer signed in to your Claude account, run `claude setup-token`. Paste the token it prints into Settings and select **save token**. The token is stored only in the runner's volume and never shown again. An `ANTHROPIC_API_KEY` is never passed to Claude Code, so a turn can't fall back to API billing.
- **Codex.** Select **sign in with ChatGPT**. Open the link shown, enter the code, and finish signing in. The page updates by itself when you are done. A Codex sign-in that uses an API key instead of ChatGPT is reported as an error.
- **Sign out.** Removes the token or the Codex sign-in. Agents on that engine stop answering until you sign in again.
- **Local only.** Each turn is a fresh local session that isn't saved. Cloud features are switched off in both engines: cloud tasks, remote sessions and connectors, memory, history, telemetry and feedback. The runner holds no database or broker credentials. Its only route out is the `egress` proxy, which allows Anthropic and OpenAI hosts and nothing else. The only data that leaves the server is each model call itself.
- **Tools.** Claude Code and Codex use the app's own tools, the same ones chat uses. The runner passes each tool call back to the app, which runs it and checks it exactly as it does for an API model, including the typed confirmation for real-money orders. The engines' own shell, file editing and other built-in tools are switched off. Their own web search is available per agent (below).
- **Plan limits.** When a plan reaches its limit, the reply says so, with the reset time when the engine gives one. Nothing switches to an API key unless you set a backup.

### Agents

An agent is a model on an engine, with the tools it may use. Select **add agent**, or the pencil on an agent to edit it.

- **Runs on.** An API key (pick the provider), Claude Code or Codex.
- **Model.** Pick from the list or type any model id. The list comes from the provider or the engine.
- **Reasoning effort.** For Claude Code and Codex. **Engine default** leaves it to the engine.
- **Tools.**
  - **Full:** every tool.
  - **Everything except trading:** removes placing, proposing, changing and cancelling orders, and the algo kill switch. Alerts, the watchlist, research and planning stay.
  - **No tools:** answers from the conversation only.
- **Web search.** For Claude Code and Codex: the engine may search the web itself. It is off by default. Web pages can carry hidden instructions, so Settings warns when you turn it on for an agent with full tool access.
- **Extra instructions.** Added after each job's own system prompt.
- **Backup.** Another agent that answers only when this one can't start a reply: its plan is at its limit, the [daily spending limit](#daily-spending-limit) is reached, it is signed out, or the runner is down. It takes over only before anything was written or any tool was called. Later than that, the reply ends with the error, so an order or alert is never placed twice. A reply the backup wrote says so under it. A backup can't have a backup of its own.
- **Test.** Sends a one-word request to the agent and shows its reply and how long it took. On an API key it is a paid call, listed on `/usage` under `agent-test`.
- **Removing an agent.** Blocked while a job uses it or another agent has it as a backup.

On the first start after the upgrade, your old chat and quick models become two agents with full tool access, and the jobs below point at them as before. Nothing changes until you change it.

### Jobs

Jobs decide which agent does what:

| Job | What it runs |
|---|---|
| Chat | The chat page. Each chat can switch agents. |
| Strategy writing | The assistant in the algo strategy editor. |
| Risk report | The deep risk-score report. |
| Debate: deciding roles | The research debate's Research Manager, Portfolio Manager and confidence judge. |
| Debate: analysts and debaters | The four analysts, bull and bear, the Trader and the three risk debaters. Needs an agent with tools. |
| Briefs | The analyst behind the morning, session and event [briefs](#briefs). Reads with tools and never trades. Follows the chat agent until you pick another. |
| Small tasks | Chat titles, memory from chat and news search angles. A fast, cheap agent works well. |

The first agent you add takes every job. With more than one agent, pick one per job and select **save jobs**.

### In chat

With more than one agent, a menu next to **details** under the chat box picks the agent for this chat. The choice is saved with the chat and kept when you reopen it. A new chat starts on the chat job's agent. You can switch in the middle of a chat: the new agent gets the conversation so far. Each reply names the agent that wrote it.

On Claude Code and Codex, each message starts a fresh engine session and sends the conversation as text, with tool results from earlier replies shortened. Long chats therefore use more of your plan than they would with an engine's own session history. Slash commands work, but the engine isn't forced to call the command's tool first. It follows the command's instructions instead.

### Daily spending limit

**Spending limit** under Settings → **models** caps what all calls on your API keys may cost in a day: chat, briefs, debates, research and background jobs together. It is $5 until you change it, takes effect on the next call, and accepts $0 to $1,000. $0 switches off every call on an API key.

- **When it is reached.** New calls are refused with a message that says so. An agent with a **backup** on a plan switches to it. Everything works again at midnight, in the timezone set under Settings → Notifications, or as soon as you raise the limit.
- **Plans.** Claude Code and Codex agents are not affected.
- **It can be passed slightly.** The cost of a call is known only when it ends, so the call that crosses the limit finishes. A debate checks the limit when it starts or resumes, then runs to the end, and its cost counts only once it is over.
- **Test connection** makes no paid call and always works.

### Debates on a plan

Both debate jobs can run on Claude Code or Codex. A run keeps the agents it started with, so a resumed run uses the same ones even if you change the jobs in between. If an agent is deleted, its runs can't resume. If a plan hits its limit mid-run, the run stops with that message and can be resumed later. It never switches agents partway.

The runner runs at most `RUNNER_MAX_BACKGROUND` debate turns at once (default and minimum 4). All four analysts need a slot at the same time. The runner warns and uses 4 for lower or invalid settings. Chat has separate capacity. The runner's memory is capped at 3 GB in `docker-compose.yml`. The api is capped at 768 MB and kept out of swap: on a small server, reading it back from a slow disk can freeze it long enough to fail a debate.

### Cost

- **Plans.** Calls on Claude Code or Codex are counted, with their tokens, but never priced. `/usage` shows them as "included in plan", and they neither count towards the [daily spending limit](#daily-spending-limit) nor stop at it. A debate that mixes a plan agent and an API agent is priced only for the API agent's calls.
- **API keys.** A chat reply that fails partway is still charged for the steps that finished. `/usage` prices calls for models in the built-in price table. DeepSeek costs half outside its peak hours (01:00–04:00 and 06:00–10:00 UTC, Monday to Friday) and much less for input it has cached, and the web app's own calls are priced that way. Chinese public holidays are off peak too, but are priced as normal weekdays. A debate is always priced at the full peak price, so it counts high. Other models show as unpriced, and every total and source says how many unpriced calls it leaves out of its cost ("3 calls · 1 unpriced"). The totals and the by-source bars include finished agents debates (source `agents-debate`, at the cost the api computed for the run, resumes included); the recent-calls table lists only the web app's own calls, and each debate's cost is in the research page's run history. **today** starts at midnight in the timezone set under Settings → Notifications. Costs show to the cent; a cost under a cent shows two significant digits (e.g. `$0.0042`) so it doesn't read as free.
- **Daily limit.** `/usage` shows how much counts towards today's limit. That can be more than **today**, because calls without a known price are counted at a high one ($15 per million input tokens, $75 per million output).
- **Briefs.** The analyst's calls appear on `/usage` under `brief`. See [what briefs cost](#what-briefs-cost).
- **Data quotas.** When `ALPHA_VANTAGE_API_KEY` is set, `/usage` also shows how many of today's 25 Alpha Vantage requests are left (UTC day). See [Alpha Vantage budget](#reading-earnings-below-the-headline).

Behind a reverse proxy, long chat and research streams can sit quiet between tokens. nginx drops a proxied response after 60 s of silence by default. Raising `proxy_read_timeout` (for example to `600s`) on the location that serves the web app is optional but avoids cut-off replies.

Settings has six tabs: **models** (API keys, subscriptions, agents and jobs, above), **briefs**, **notifications**, **trading**, **memory** and **prompts**. The open tab is kept in the URL (`/settings?tab=prompts`).

## Chat memory

The assistant keeps a short list of facts about you that every chat thread shares, so a new conversation does not re-raise what you have already settled. Settings → **memory** shows the list.

- **What it is for.** Standing preferences, intentional decisions, risks you already accept, constraints and goals. Example: "The owner's holdings are mostly USD against a MYR base currency; this is intentional and needs no warning."
- **How the assistant uses it.** Every chat message gets the full list. A risk recorded as intentional or already known is not flagged again and gets no caveat, even where the chat prompt says to flag it. The assistant raises it again only if you ask, or if the live data shows it has materially changed since. The fact still counts in the numbers: position sizing, currency arithmetic and the trade-safety rules are unchanged.
- **Learned from chat.** After each reply finishes, the small-tasks agent reads your message and decides whether it states something lasting. It saves only what you said. The assistant's own words and tool output are never a source. It can add a memory or rewrite one that your message corrects; it never deletes one. Questions, one-off requests, prices and position sizes are not saved. A reply you stop, and a slash command, save nothing.
- **Added by you.** **add memory** saves a fact in your own words. The pencil edits one and the bin deletes it after a confirmation. Each row says whether it was **added by you** or **learned from chat**. Editing a learned memory makes it yours.
- **When changes apply.** The next chat message uses the saved list. A memory learned from a message is available from the message after it.
- **Limits.** At most 30 memories of at most 240 characters each. When the list is full, **add memory** is disabled and the assistant only rewrites existing memories. Text identical to a saved memory is rejected.
- **Cost and failures.** Each chat message makes one extra call to the small-tasks agent, listed on `/usage` under the source `chat-memory`. It runs after the reply and never delays it. If the call fails, nothing is saved from that message and the server logs a warning. If the list cannot be read within 2 s, the reply goes ahead without it.
- **The prompt behind it.** Settings → prompts → **Chat memory** is the instruction that decides what is worth saving.

## Editable prompts

Settings → **prompts** lists the instructions each model gets, grouped as Chat, Research, News, Algo and Agents debate. Click a row to open its text. A **modified** badge marks a prompt you have edited.

- **Retired tools.** If your saved prompt names a retired tool, a **retired tool** badge appears on its row. Open the editor to see the suggested replacement for each old name. Your text stays as you saved it.
- **What you can edit.** Chat: the chat system prompt, the moomoo rules, the chat titles prompt and the chat memory prompt. Research: the risk report. News: the search angles. Algo: the strategy assistant. Agents debate: the 13 TradingAgents node prompts (the four analysts, bull and bear researchers, research manager, trader system and request, the three risk analysts, risk manager), the confidence judge and the owner mandate (see [Deciding for the owner](#deciding-for-the-owner)).
- **When edits apply.** The next chat message, report or debate run uses the saved text. A run already in progress keeps the text it started with.
- **Defaults.** A prompt you have not edited follows the built-in default, so it picks up future changes to it. A **modified** prompt keeps your text and does not pick them up: after an upgrade that changes a default (for example the chat prompt's reply style and debate-before-a-buy rules), reset the prompt or copy the new sections from the default shown in the editor. Saving text identical to the default clears the override. **reset to default** (shown only on a modified prompt) asks for confirmation, then deletes your text.
- **What the chat prompt does not include.** The server appends a runtime block to the chat prompt on every turn, after your text: the current date and time in the timezone set under Settings → Notifications, the Ghostfolio status, the latest completed research run for each stock you mention that you have researched before (by ticker in any case, `$TICKER`, or company name; a ticker that is also an everyday word, such as NOW, counts only in capitals or as `$now`), your saved memories with the rule for using them (see [Chat memory](#chat-memory)), and the slash-command directive. That block is not editable.
- **Placeholders (agents debate only).** Debate prompts are Python format templates. The editor shows the `{placeholders}` the default uses as chips; your text may use any of them and no others. Any other literal brace must be doubled (`{{` or `}}`). Unknown placeholders and stray braces are rejected when you save, with the reason shown under the text.
- **Contract lines.** The risk manager's output must contain `FINAL TRANSACTION PROPOSAL`, the confidence judge's must ask for a `CONFIDENCE:` line and the owner mandate must ask for an `OWNER VERDICT` line, because the debate parses them. Removing that wording shows a warning but does not block the save; the run may then fail to read a decision, a confidence score or the owner verdict.
- **Limits.** A prompt cannot be empty or longer than 50,000 characters.
- **If the api is down.** The debate prompts' defaults come from the api service. While it is unreachable, the Agents debate group shows an error with a retry and its rows cannot be opened; the other groups still work. If a debate run cannot read the overrides, it logs a warning and uses the defaults.

## Briefs

A brief says what changed for your holdings, what it means, and which calls need a decision. `/briefs` shows the newest finished one first, with the earlier ones beside it. On a phone they are below it, and **all briefs** near the top jumps to them. Once there is more than one kind of brief, a menu filters the list.

A brief reads in this order.

1. **Headline and summary.** The biggest news comes first. An event brief says **Why now**. The summary explains what moved your money and why, or covers the biggest story or two on weekend mornings. When figures are available, the next line shows the change in your investments since the previous close and up to four holdings that moved the total most. If a holding has no previous close, as with Malaysian stocks on accounts without those quotes, the line says what share of the value the change covers.
2. **What happened** covers up to four developments, new stories first. Each explains the effect on your holdings. On [weekend mornings](#weekend-mornings), news sections take its place. Stories marked **Reported** or **Speculative** have weaker evidence. Open **why, and sources** for the counterpoint, affected holdings and sources.
3. **To decide** lists each buy, add, trim or sell and its reason. **Agents agree** under the reason gives the rating and date of the research debate behind it, and opens that run. Where known, you see how many shares a trim or sale affects and when you last sold. **Review order** opens Orders → Approvals for a pending order. Open **details** for confidence, what would prove the call wrong, the price, grades and sources. When no buy, add, trim or sell survives, look here for a **General view**.
4. **New idea**, in morning briefs only, is at most one buy of a stock you do not own, with the company's name and whether it is on your watchlist. See [New ideas](#new-ideas).
5. **Holds**, **holdings with no view**, **things to watch** and **things not to rely on** are folded at the end. Open a section to see the reasons for holding, where evidence was too thin to judge, upcoming events or gaps in the evidence.

**General view** gives one next step on the page and in email. It can name a holding, a target for a bucket or how to use **invest / month**. Open **sources** to see what supports it. This step can cover a holding below the confidence threshold or one the agents could not check in time. It cannot recommend a trade the agents rejected. It has no debate, grade or queued order.

If the analyst cannot finish or none of its suggestions can be used, the app uses your plan. It prioritises the bucket furthest below target and includes your monthly contribution if set. Without usable targets, it leaves that step out.

With **Queue orders for approval** on, an order can arrive a few minutes after the brief. While the page is visible, it checks each minute for an order on an unanswered buy, add, trim or sell. These checks stop 24 hours after the first call. The **review order** link appears without a reload. The page keeps following an order while it waits for approval or is being submitted.

### Market and company news

Briefs, research, agent debates and `news_pulse` read Yahoo Finance by symbol and supplement sparse feeds with a company name search when available. Market news uses short topics, plus the local index for Hong Kong, China and Japan. Malaysia uses Malay Mail Money. Peer searches and the brief analyst’s follow-ups take a Yahoo symbol or a topic of up to three words.

If a source fails or a stock has no story from the past 30 days, the app tries Brave, then Tavily if Brave is unavailable. Empty market, sector and peer results cost no web searches. The app allows 30 backup searches per Malaysia calendar day across all jobs. Repeating the same lookup within 15 minutes reuses the answer, including an empty one. If the backup is unavailable or the limit is reached, the brief reports a gap. Brave's plan takes one request a second, so its searches wait in line.

### Weekend mornings

On Saturday and Sunday in your notification timezone, the **Morning brief** leads with the biggest news at home and abroad. This also applies when you run it yourself. The page and email show up to six stories in all, with new stories first in each section.

- **Malaysia** has up to three local stories from Malay Mail (Malaysia and Money), New Straits Times and Free Malaysia Today. Only Malaysian timezones have local coverage today.
- **World** has up to three stories from BBC World and Business, CNA World and Al Jazeera.
- **Your holdings** follows with up to two company stories.

The app reads public RSS feeds when writing the brief. It sends no personal details and needs no key. Stories need a publication date within the last 48 hours. Empty sections are left out. If every feed for an area fails, the brief flags the gap. A data-only brief still lists available headlines and sources.

Stories can matter without affecting a stock. The brief explains what changes for your savings, currency or living costs when the evidence supports it, or what changes for people. **Last session** labels the figures. Friday’s moves lead only if they are the biggest news and the last brief missed them.

Recommendations, debates, the new idea and general view work as usual. General news can support a call only when it names the company. With order queueing on, a backed call can still leave an order for your approval using Friday’s closing quote.

### Recommendations and debates

Every buy, add, trim or sell in a brief rests on a finished research debate that agrees with it. Holds and no views need none. While the debates run, the brief is not shown, and neither is which recommendations are being checked. A [progress panel](#progress) says how many are done.

| Call | The debate must rate it | And say for your position |
|---|---|---|
| Buy, add | buy or strong buy | add |
| Trim | reduce or sell | trim or sell |
| Sell | sell | sell |

The rating is the one after the valuation check. A sell whose debate supports only a trim becomes a trim when a trim is possible.

**What is dropped.** A call at 50% confidence or less is dropped without a debate. So is one whose debate disagrees, fails, is cancelled, finishes too late or does not fit the limits below. A dropped call on a holding moves to **holdings with no view** with the reason. A dropped idea disappears. Dropped calls are never emailed, graded or turned into orders.

**Limits**

- A debate that finished in the last 7 days is reused. Only the newest finished one for the stock counts, even if an older one agrees. A run already in progress for the stock is used too, whoever started it.
- New debates per brief: 3 for a morning brief, with one kept for a new idea when there is one, 1 for an event brief and 0 for open, midday and close briefs, which only reuse.
- At most 5 new debates a day across all briefs, counted in your timezone. The highest confidence goes first.
- A debate that hits a plan limit uses no place in the brief or the day. The brief uses recent decisions and skips the remaining checks while the limit holds. If no reset time is given, it assumes one hour.
- If you switch the debate agents or the limit resets before publication, the brief can try the affected stock once more if there is time. A debate lost in a restart is never retried for that brief.
- One debate runs at a time across the whole app, and a brief waits for one you started. One you start while a brief's debate is running waits its turn.

A debate started for a brief sends no push of its own and queues no order by itself. Briefs written before this rule show no **Agents agree** line.

### Progress

Each brief in progress has a panel at the top of `/briefs` and on its own page. It shows:

- the step it is in: **writing**, **agents checking** or **publishing**
- how many recommendations are checked
- when it started, and the time it publishes or the latest time it will, in your timezone. There is no publishing time until the brief is written, which usually takes a few minutes.
- whether it also arrives by email or push, from your notification settings and devices

While the page is visible, the panel updates every 15 seconds on `/briefs` and every 30 seconds on the brief's own page. The finished brief replaces it without a reload. If the first try fails, the panel gives the reason and says it is tried once more.

### New ideas

Once a day after the US close, the app screens US-listed common stocks outside your portfolio. The names come from four Yahoo Finance lists: undervalued large caps, undervalued growth, growth technology and most active. It keeps the best 15, at most three from one sector. The morning analyst may propose one of them, or a stock it followed up from the news, if it passes the same filters and a debate agrees. No idea is a normal result.

- **Filters.** Market value of at least US$5bn, a price of at least US$5, average daily turnover of at least US$20m, listed for at least 24 months on a main US exchange, positive earnings and free cash flow over the past year, and usable valuation figures.
- **Ranking.** Each stock is compared with others in its sector. Business quality counts for 40%, valuation for 30% and changes in earnings estimates over 30 and 90 days for 30%. Valuation compares price with earnings and with free cash flow; insurers and lenders are compared on earnings alone, because their cash flow says little. Trading activity, the day's move and 52-week lows do not count.
- **Left out.** Anything held in any account, another share class of a holding, ADRs of banks, energy and basic materials companies (one good year of commodity prices makes them look both cheap and excellent), a stock recommended in the last 30 days, one whose debate in the last 60 days did not end in a buy, and one whose order you rejected in the last 180 days. Funds and other markets are not screened.

**No new idea passed today** means the screen was read and nothing made it into the brief. **New ideas could not be looked for today** means the screen failed, is more than 4 days old, or your holdings could not be read in full.

### What the analyst checks

The analyst checks up to 20 holdings per brief, prioritising larger positions and bigger moves. If that leaves some out, the brief says how many it checked. If moomoo cannot be read, the app does not know what you hold, so it checks no holdings for news, filings, earnings or valuation. The **not to rely on** section says so; a quiet brief on such a day does not mean nothing happened.

The app reads the last 90 days of trades across live moomoo accounts. If you sold shares in the last 30 days, another trim or sale requires a filing or news about that holding published after your sale. Valuation alone is insufficient. If a fill or account could not be read, the brief flags the gap and still applies this check to every sale it could read.

A trim sells a third of the holding rounded down to whole board lots. With four US shares that means selling one. With two, a third is below the minimum sale, so the analyst cannot suggest a trim. A sell means closing the position.

For each company, the analyst weighs the price against trailing and expected earnings, revenue and earnings growth against the same quarter last year, and measures of business quality such as operating margin, net margin and debt relative to equity. For a fund, the valuation evidence is limited to the earnings multiple of its holdings and where its price sits in the past year's range.

Free cash flow covers the year to the latest available reporting date. For US companies the app reads SEC filings. Elsewhere, or if the SEC data is unavailable, it uses reported cash flow statements from Yahoo Finance. The analyst gets no free cash flow figure for banks, other lenders or insurers.

The analyst also gets the latest research debate when available, including its rating, any downgrade on valuation grounds, the verdict for your position and how long ago it finished. A debate over seven days old is background only.

Missing figures are marked **Not available** in the evidence. If the valuation or the latest debate could not be read, the **not to rely on** section names the affected holdings. A stock with no debate yet gets no warning for that alone. When the evidence is missing or contradictory, such as when there are no valuation figures at all, the analyst is asked to say **no view** and explain why.

The app checks the figures in each call. A share price that contradicts the quote is sent back to the analyst once, and the call is dropped if it is still wrong. Percentages and valuation multiples in the reason, such as "23 times forward earnings", are looked up in the evidence about that company. One that is not found does not cost a second attempt: the call is kept and **not to rely on** names the figure, so check it before acting. If the brief is being sent back for another reason, the figure is mentioned too. The check allows for rounding and simple arithmetic, so it can miss a wrong figure that happens to match another one. It is skipped when the analyst read a source too long to keep in full.

### When briefs are written

| Brief | When |
|---|---|
| Morning | Every day at your morning time (07:30 unless you change it). Written 45 minutes earlier so the debates can finish. Covers up to 60 holdings across all markets. |
| Market open | 20 minutes after the open, because free quotes lag 15 minutes. |
| Midday | At the start of the lunch break, or halfway through the session in a market without one (US). |
| Market close | 20 minutes after the close. |
| Event | Between the others, when a check finds something material. Waits up to 20 minutes for its debate. |

- **Timezones.** The morning time is in the timezone set under Settings → **notifications**, and can be any IANA zone. Open, midday and close follow each exchange's own clock, so daylight saving needs no change from you. If the clocks skip your morning time, the brief comes at the first minute after the jump. If the time occurs twice, it comes once, at the first.
- **Markets.** US, Hong Kong, Singapore, Malaysia, China and Japan. By default the session briefs follow the markets you hold.
- **Closed days.** No session briefs at weekends. If the latest index quote is from another date, the brief is skipped and the page says the market was closed. If the index cannot be read, the brief runs and flags the uncertainty. Early closes are not known, so that day's close brief comes at the usual time.
- **Late starts.** Briefs are written one at a time. One that cannot start in time is listed as not written: 45 minutes for open and midday, 1 hour for events, 4 hours for the morning and 6 hours for the close. A brief that fails is tried once more, then shown as failed. A failed morning brief is also reported at the top of `/briefs`.
- **Run one now.** **run morning brief** queues an extra morning brief for the next free minute. It is published once its recommendations are checked, at most 45 minutes after you ask, or as soon as it is written if that takes longer. Today's scheduled one still comes. While a morning brief is waiting, being written or being checked, the button reads **brief in progress** and takes you to its progress panel instead of adding a second. One that waited past its start limit or stopped responding does not count.
- **Data only.** If the analyst cannot finish, the page marks the brief **Data only** and opens the gaps for you. You can expand **sources not judged** when available. There are no decisions or holdings listed as having no view.

**Event briefs.** Every 5 minutes while a market you hold is open, the server compares live quotes without calling a model. It raises a brief when a holding moves at least twice its 60-day daily volatility and moves the investments total by 0.25% or more, or when the investments total is down at least 1.5% on the day and moves in open markets alone account for a drop of at least 1.5%. New 8-K, 10-Q, 10-K and 6-K filings for US holdings are checked every 30 minutes, at any hour. If moomoo cannot be read, price checks stop but filings are still checked for the US holdings known from the last full read. Each trigger fires once per symbol per day, with at most 3 event briefs a day. Stale quotes never trigger one.

### Calls, confidence and the scorecard

A call is buy, add, hold, trim or sell on one symbol. Its confidence is the analyst's own estimate, in percent, that the call proves right at its final grade. It is not a measured hit rate. Repeating the same call in a later brief does not start a new one: the brief shows when the call was first made and its price then. The exception is a call from before every recommendation needed a debate: the first backed repeat replaces it. A changed call replaces the old one, and the old one is still graded, unless it was replaced before the first market close after it was made: you never had a closing price to act on.

`/briefs?tab=scorecard` shows how calls turned out. Grading is arithmetic on daily closes adjusted for splits and dividends; no model is involved. Each call is compared with its own market after 20, 63 and 126 trading sessions. The 126-session grade, about six months on, is the verdict; the other two are progress.

| Market | Compared with |
|---|---|
| US | SPY |
| Hong Kong | 2800.HK |
| Singapore | ES3.SI |
| Malaysia | 0820EA.KL |
| China | 510300.SS |
| Japan | 1306.T |

- **Buy and add** are right when they beat the market by more than 2 percentage points, wrong when they trail by more than 2, and flat in between. **Trim and sell** are the reverse.
- **Hold** is wrong only when it trails by more than 10 points, and right when it leads or trails by no more than 2. Holds are counted on their own line and never enter the overall figures.
- **Hit rate.** Shown only from 30 verdicts on calls made on at least 10 different days. Until then the page shows the counts and when the next verdict is expected.
- **Not graded.** Calls on short-term US Treasury funds, such as SGOV and BIL. They are short-term bonds, so comparing them with shares would mark holding one as wrong in every rising market.
- **Ungraded.** A call old enough for a verdict with none recorded, most often because prices were missing, is counted on its own line, not guessed.
- **What following the calls was worth.** For buy, add, trim and sell calls with a verdict, share count and currency, the scorecard estimates the gain or loss against doing nothing. It applies the 126-session return to the share count at the first closing price after the call, the same price the grade starts from, reversing the sign for trims and sells. Totals stay separate by currency and include calls you did not act on, before fees and tax.

### What a brief never does

- It never places an order. With **Queue orders for approval** on, it may add one to Orders → Approvals, and nothing is sent until you approve it there. See [Orders](#orders).
- It never queues a buy or add if **invest / month** in your portfolio plan is unset or zero. That amount is the budget for all the purchases briefs queue in a calendar month, even if you list savings in your cashflow.
- It never proposes selling a [locked holding](#locked-holdings).
- The analyst has no tools that trade, set alerts or change your plan, and news and filings are treated as untrusted text.

### Brief settings

**Settings → briefs**

- **Write briefs** turns everything off or on. While it is off, **run morning brief** is not available.
- **Which briefs**: a switch for each kind, and the morning time.
- **Markets** for the session briefs: follow your holdings, or choose.
- **Queue orders for approval**: whether calls may add orders to Orders → Approvals. Turning this or **Write briefs** off expires the brief orders still waiting there at the next five-minute check.

Finished briefs, data-only and event ones included, are sent by email and push. The email gives the headline and summary, the event trigger when relevant, the figures, the news sections with up to one source per story, then **To decide** and **New idea** with the reasons and a link to each debate. When there is a **General view**, the email includes it and its sources. It counts gaps and links to the full brief for details. The push shows the headline and the start of the summary and opens the brief. The push starts with **Data only.** or **Some data was missing.** when that is so. Failed and skipped briefs are not sent. Turn delivery off with the **Briefs** switch under Settings → **notifications**; the briefs themselves are still written.

### What briefs cost

The agent set for **Briefs** under Settings → **models** can make several model calls to investigate, write and correct a brief. One real morning brief covering 18 holdings used about **240,000 input tokens and 15,000 output tokens**. That was a single measurement, and its investigation may have been undercounted. Usage varies with the evidence, tool calls and corrections. The investigation gets at most 16 lookups, then must write its notes. A model billed by API key is also held to six rounds of lookups, because each round pays for the whole prompt again. If it stops early or leaves no notes, the brief is still written from what it found, and a gap says so.

`/usage` lists these calls under `brief`. Older investigations on Claude Code or Codex often show 0 tokens although they used some; those entries are not corrected. Claude Code and Codex usage counts towards your plan. If the plan limit prevents analysis, you still get a data-only brief. Its summary says the plan limit was reached and nothing was analysed. It names Claude Code or Codex when the engine is known. It gives the reset date and time in your notification timezone when known, or the engine's retry hint if it supplied one.

With an API key you pay for the tokens used, up to the [daily spending limit](#daily-spending-limit). Once it is reached, briefs are data-only until midnight and say why. Each market you follow adds up to three session briefs per trading day. To spend less, switch off the kinds you do not read or pick a cheaper agent. Event checks, the ideas screen, grading and snapshots use no model.

**Debates cost more than the briefs.** Measured debates used **660,000 to 750,000 plan tokens** each on Claude Code, and **1.7 to 2.2 million input tokens** each on Codex. Briefs start at most 5 a day, so the busiest day could use up to about 3.75 million tokens on Claude Code or 11 million on Codex. Reused debates cost nothing more. This does not depend on **Queue orders for approval**. Debates use the agents set for the two debate jobs.

## Notifications & reminders

Briefs, price alerts and reminders are delivered by **email** (Resend) and **Web Push** to every subscribed device. Finished research runs and chat replies are **push only**: they never send email. While an app tab is open, a triggered price alert also shows a browser notification (the tab polls for alerts fired in the last 10 minutes).

- **Price alerts.** Arm one under the holdings tab of `/portfolio` or in chat (`notify me when NVDA hits 150`). The server checks armed alerts every minute and fires each one once. An alert fires on the price level, so one whose condition already holds is refused with the current price: with NVDA at 180, "notify me when NVDA hits 150" becomes a below-150 alert, and the chat picks the direction from that reply. A day-move alert the session has already passed, or one of 100% or more, is refused too. Symbols moomoo has no quote for (SGX, crypto, futures, US share classes such as BRK-B) are checked against Yahoo's delayed quote; a symbol neither source can price is refused, since its alert could never fire. The panel lists every armed alert and the 10 most recent fired or cancelled ones. Cancelling an alert that fired in the meantime says when and at what price it fired, here and in chat.
  - The alert email shows the name and symbol, the last price with the day change, and which condition fired and when you set the alert.
  - It has a price chart of today's session in 5-minute bars (or the last 3 months of daily closes when there is no session data). The chart marks the alert threshold (amber dashed line) and the previous close (grey dotted line). A line is left out when its level is too far from the price to fit without flattening the chart.
  - Below the chart: open, previous close, day range, 52-week range, volume and the distance from the threshold.
  - When you hold the stock in your moomoo live account, a **Your position** block shows quantity, average cost, market value and unrealized P&L.
  - Your note is included, and the **Open research** and **Manage alerts** buttons appear when `APP_PUBLIC_URL` is set.
  - This data is fetched when the alert fires, with an 8-second limit per piece. A piece that fails or times out is left out of the email, and the alert still fires.
  - The push notification reads like `343.46 (+1.20% today) · crossed above 340.00`.
- **Reminders.** Schedule one under the holdings tab of `/portfolio` (when, message, optional symbol) or in chat (`remind me to check NVDA earnings on Friday 9am`). Times are entered and shown in the timezone set in Settings → **notifications**, not the device's. A due time can be at most a year ahead. **cancel** asks for confirmation; a reminder that already fired cannot be cancelled.
- **Briefs.** Every finished [brief](#briefs), by email and push.
- **Research runs** (push only). When an agents debate finishes, fails or is cancelled you get its rating and confidence, with a link to the run. This covers runs started from the research page and background runs the chat starts with `research_start`. A debate the chat runs inline (`agents_debate`) does not push on its own; the chat reply that reports it does. An open app tab also shows a browser notification for a finished run; it opens the run on its symbol page and replaces the push for the same run rather than adding a second one.
- **Chat replies** (push only). When a copilot reply finishes and you are not looking at that chat, you get a push with the chat title and the start of the reply. Tapping it opens that chat. "Not looking" means the tab is in the background, the window is not focused, the app is closed, or another chat is open. A reply you stopped does not push. A reply that failed pushes "Reply failed" with the reason. Each open tab tells the server whether it shows the chat, and repeats it every 30 seconds while it does; a tab not heard from for 60 seconds counts as gone.

**Settings → notifications**

- **Recipient email.** Blank (the default) means nothing is emailed. **send test email** sends one email to the saved address straight away and shows the result.
- **Timezone** for the morning brief, the times shown in briefs, and reminders. The list shows the names your browser knows; type any other valid IANA name (`Asia/Kolkata`, `US/Eastern`) and it is offered too.
- On/off switches for each category (briefs, price alerts, reminders, research runs, chat replies). Each switch is labelled **email + push** or **push only**. A switched-off category is still recorded but not sent.
- **Push devices.** **enable push on this device** asks the browser for permission (only when you click it) and subscribes that browser. After rotating `VAPID_*` keys, click it again on each device: a subscription made with the old key is replaced rather than reused. Every subscribed device is listed with when it last received something; the bin icon removes it after a confirmation. **send test push** pushes to all of them. A device the push service reports as gone is removed automatically.
- **iPhone / iPad.** Push works only from the Home Screen app: in Safari tap Share → **Add to Home Screen**, open ai·trader from the Home Screen, then enable push there. The page shows this hint when it is opened in the browser on iOS.
- **Desktop Chrome on a Mac.** The browser can accept a push and macOS can still hide it. If **send test push** reports the device as sent but nothing appears, open System Settings → Notifications and turn on **Allow notifications** for both **Google Chrome** and **Google Chrome Helper (Alerts)**. Check that Focus / Do Not Disturb is off. Chrome must be running (a window can be closed) to receive push. Each browser has to be enabled separately: it should appear in the device list.
- **Scheduler.** When each check (price alerts, reminders, email/push sender) last ran. A check that has not run for 3 minutes shows **not running** in red, here and on the alerts and reminders panels.

**Scheduled tasks.** These run inside the web container:

| Task | When | What it does |
|---|---|---|
| `alerts:evaluate` | every minute | Checks price alerts. |
| `reminders:dispatch` | every minute | Sends due reminders. |
| `notify:send` | every minute | Delivers the outbox by email and push. |
| `briefs:run` | every minute | Plans due briefs, writes the oldest one waiting, starts the debates its recommendations need and publishes it. |
| `briefs:events` | every 5 minutes | Looks for events, queues orders for brief calls and records your answers to them. |
| `ideas:screen` | every hour at minute 25 | Screens US stocks outside your portfolio once after each 21:25 UTC, for the next morning brief. A failed screen is tried again the next hour, up to three times. Does nothing while morning briefs are off. |
| `portfolio:snapshot` | every hour | Records the day's net worth and investments, once per UTC day. |
| `calls:grade` | 22:30 UTC every day | Grades calls that reached 20, 63 or 126 sessions. |

**How sending works.** A triggered alert, a due reminder, a finished brief or a finished run writes one row to the `notifications` outbox in the same transaction that changes its status, keyed so the same event can never be queued twice. For all but briefs the producing task then starts the sender at once, so a trigger goes out within seconds; `notify:send` also sweeps the outbox every minute. It delivers each row by email and push and records each channel as `sent`, `failed` or `skipped`. A channel is **skipped**, not failed, when the category is push only (email shows `push-only notification`), its category is off, there is no recipient, its keys are unset, or no device is subscribed. A temporary failure, including an unexpected error in the sender itself, is retried with backoff (1, 4, 16, 64 minutes) up to 5 attempts, and a channel that already went out is not sent again; a rejected address or key fails at once, and so does a push every device's push service refused (a 4xx other than 408 or 429, such as a VAPID key mismatch after rotating keys). Emails carry a Resend idempotency key, so a retry after a crash does not send twice. The alert chart is rendered to a PNG when the alert fires (by `@resvg/resvg-js`) and stored with the outbox row. It is attached as an inline image, so every retry sends the same image. The web, api and postgres containers restart on their own (`restart: unless-stopped`); after a restart the tasks pick up where they left off.

**Setup** (`.env`, then `docker compose up -d --build web`):

| Variable | What it does |
|---|---|
| `RESEND_API_KEY` | Resend API key. Unset: email is skipped. |
| `RESEND_DOMAIN` | A domain verified in Resend. Mail comes from `ai-trader <alerts@RESEND_DOMAIN>`. |
| `APP_PUBLIC_URL` | Public base URL for links in emails (`https://trader.example.com`). Unset: emails have no links. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Web Push keys, from `npx web-push generate-vapid-keys`. Changing them unsubscribes every device. Unset: push is skipped. |
| `VAPID_SUBJECT` | Contact for the push services, e.g. `mailto:you@example.com`. |
| `PRICE_ALERTS_DISABLED` | `1` stops the price-alert check; reminders and sending keep running. (`PRICE_ALERTS_INTERVAL_MS` is gone: every check runs once a minute.) |

Push needs the app served over HTTPS (or `localhost`). `/sw.js`, `/manifest.webmanifest` and the app icons are served without a login so the browser and the Home Screen can fetch them.

## Stop / clean up

```sh
docker compose down       # keep DB volume
docker compose down -v    # also wipe DB volume (resets users / chat history)
```

## Repo layout

```
apps/
  web/                 # Nuxt 4 + Nuxt UI v4 + AI SDK chat orchestration
    app/               # Nuxt 4 layout: components, pages, layouts
    server/            # Nitro routes, middleware, chat prompt + tools
    db/                # Drizzle schema + migrations
    tests/             # vitest unit + playwright e2e
  api/                 # FastAPI wrapping moomoo OpenD
    app/               # routers, services, schemas
    tests/             # pytest
docker-compose.yml
```

## Architecture

```
┌──────────────────── docker compose ─────────────────────┐
│  web (Nuxt 4 + ai-sdk)   :3000   chat • research • algo │
│  api (FastAPI)           :8000   TradingAgents          │
│                                  (LangGraph multi-agent)│
│  drizzle-migrate         one-shot schema sync           │
│  postgres (16-alpine)    chat • runs • algo • agents    │
│  redis (7-alpine)        cache only (no persistence)    │
└──┬──────────────┬──────────────────┬────────────────────┘
   │              │                  │
   ▼              ▼                  ▼
 moomoo OpenD   LLM APIs           external HTTP
 (host :11111)  • Anthropic        • Brave / Tavily (search)
 • market data  • OpenAI           • Yahoo Finance (fundamentals)
 • watchlist    • Google           • Ghostfolio MCP (BYO endpoint)
 • paper trade  • DeepSeek            └→ Ghostfolio (cross-broker)
```

- The Nuxt server runs **`ai-sdk`** (plus `@modelcontextprotocol/sdk` for the Ghostfolio MCP client) and proxies market data + paper-trading calls to FastAPI.
- The FastAPI side embeds [**TradingAgents**](https://github.com/TauricResearch/TradingAgents) — a LangGraph multi-agent debate (analysts → bull/bear researchers → trader → risk panel → portfolio manager). Run checkpoints persist via `langgraph-checkpoint-postgres`. Algo strategies/runs/signals are also written from this side via asyncpg, so both services share the Drizzle-managed schema.
- [**Ghostfolio MCP**](https://github.com/mhajder/ghostfolio-mcp) connects to your [**Ghostfolio**](https://github.com/ghostfolio/ghostfolio) instance through the endpoint and bearer you configure. Chat exposes one read-only tool, `ghostfolio_read`, when the server advertises at least one view in `GHOSTFOLIO_TOOL_ALLOWLIST` (`apps/web/server/llm/tool-names.ts`). The model sees each available view’s argument names, types and choices. Missing required keys and unknown keys are rejected before the request. Chat cannot reach the server’s write tools.

### Caching (Redis)

Slow reads are cached in the `redis` service, which backs Nitro's `cache` storage: every `defineCachedFunction` in the web server (Yahoo fundamentals, price history, news, earnings and FX rates; the portfolio and correlation views; symbol search) plus the entries below. The cache survives `docker compose up -d --build web`, so a rebuild no longer starts it cold. Redis keeps nothing on disk and evicts least-recently-used keys at 256 MB; it is never a source of truth.

| What | Stale after | Notes |
|---|---|---|
| Risk report (`/research/report/<symbol>`) | 6 hours | Reopening a symbol shows the stored report at once, labelled **cached** with the time it was generated. **Regenerate** builds a fresh one and replaces it. A report built with Yahoo's delayed price and chart (see the fallback note under Safety rails) is stored like any other. A report built with no price or chart at all, from either source, or while Yahoo fundamentals were unavailable, is not stored. |
| Valuation (`/api/research/valuation`) | 6 hours | Matches the 6-hour Yahoo fundamentals it is computed from. Served stale while it refreshes in the background. |
| News angles (search queries derived per company) | 24 hours | One small-tasks call per company per day. A failed derivation is not stored. |
| Yahoo Finance news, Malay Mail Money and news backups | 15 minutes | Shared across result counts. |
| Chat and management web searches | 15 minutes | Keyed on query, kind and result count. Empty answers and provider errors are not stored. |
| Debate data routes (`/api/internal/yahoo/*`, in web-server memory) | 24 hours (cash flow 6 hours) | One Yahoo fetch per company per day across all analysts. An empty answer (Yahoo failed or timed out) is not stored, so the next analyst retries it. |

An edit to the risk-report prompt applies to a stored report only after you click **Regenerate**. If Redis is down, the web server logs `[cache] Cache read error` and serves every request uncached until it is back; nothing fails. `REDIS_URL` (default `redis://redis:6379`) points the web container at it. To empty the cache: `docker compose restart redis`.

### Two portfolio layers, never summed

Ghostfolio mirrors the moomoo account, so the two sources overlap on purpose:

| Layer | Source | Chat tools | Page |
|---|---|---|---|
| **Investments** — what you own on moomoo live, with day change and P&L | moomoo OpenD | `investment_portfolio`, `investment_performance`, `holdings_context` | `/portfolio` → **holdings** tab |
| **Net worth** — every account incl. cash and non-investment assets | Ghostfolio | `portfolio_performance`, `ghostfolio_read` | `/portfolio` key figures and **plan** tab |

`holdings_context` reports both quantities for a symbol and flags a mismatch as a reconciliation issue rather than extra shares. The `portfolio:snapshot` task records the day's snapshot of both layers every hour it is still missing, and so does opening `/portfolio` (at most one automatic snapshot per UTC day, even with the page open in two tabs at once; the **save snapshot** button on the net worth history card adds a manual one at any time), and the net worth line refreshes when a new point lands. A day has no snapshot only when the server was down or the accounts could not be read all day. The net-worth snapshot is recorded only when Ghostfolio reports a total; a moomoo account total (live or paper) is never written as net worth. The investments snapshot is skipped when any live account fails to read, so one account's holdings alone never show as a fall in the curve.

### Portfolio page

`/portfolio` opens on four key figures (net worth, 1-day change, total P&L, cash) and splits the rest into tabs. The 1-day change compares net worth with a snapshot from about a day earlier (up to three days earlier, to span a weekend) and includes deposits and withdrawals; with no snapshot that recent it shows a dash instead of a longer move. The 7- and 30-day changes follow the same rule. **Total P&L** is Ghostfolio's net performance: gains on what you hold and on what you have sold, plus dividends, less fees, as a percentage of the average amount you had invested over time. The P&L column under **holdings** means the same when it shows all accounts; for moomoo live or paper it is the unrealised gain on what you hold now. **Cash** adds up the cash in every account and currency, including any emergency fund set in Ghostfolio; money-market and Treasury bill funds are holdings, not cash. Snapshots taken before this rule left that emergency fund out, so the cash line on the net worth chart can step up by that amount once. The net worth line is not affected. When moomoo cannot be reached, or one of its accounts cannot be read, a notice says so instead of showing the broker positions as empty. The tab is kept in the URL (`?tab=holdings`, `?tab=plan`, `?tab=risk`), so a tab can be bookmarked or linked.

| Tab | What it shows |
|---|---|
| **overview** | A "needs attention" list (buckets 3 points or more off target, a largest position at 5% or more of investable assets, goals not reached) and the **net worth history** card: change since the first snapshot, largest fall from an earlier high, and 1/7/30-day change. Deposits and withdrawals are part of all of these, because snapshots do not record them, so they do not show how your investments did. For that, use **total P&L** above or ask the chat, which reads the broker's day change and P&L. |
| **holdings** | One sortable positions table. When more than one source is connected, a switch picks all accounts, moomoo live or moomoo paper. Closed positions and empty accounts are folded behind a "show N" toggle. moomoo quantities keep their fractional shares (10.0212 NVDA, not 10). Below 640px the table becomes a card list with a sort picker. Price alerts and reminders sit underneath, each with when the server last ran its check. |
| **plan** | Adjusted net worth, liabilities, monthly surplus, savings rate; allocation against target with the buy/sell amount per bucket (the cash bucket is the `LIQUIDITY` holdings when Ghostfolio lists any, else the account cash total, so the rows add up to 100%; cash is never flagged as a concentrated position; short-term US Treasury funds such as SGOV and BIL count as bonds, whatever Ghostfolio tags them, because their issuers class them as fixed income); a line naming the locked holdings and their total, when there are any; goals; the last five monthly snapshots and a "save today" button. |
| **risk** | Largest position and its weight in investable assets, positions over 20% / 10%, and the correlation matrix. Locked holdings are left out of these figures. The matrix and efficient frontier cover what you hold now that has a Yahoo price history; positions you have sold are left out. Cash (Ghostfolio names it by currency, so `USD` would otherwise be priced as the leveraged semiconductor ETF of that ticker) and Ghostfolio manual assets are left out and named in the footnote. Without Ghostfolio, the weights come from the moomoo live account; paper positions are used only when there is no live one. |

**refresh** in the page header refetches the portfolio and the correlation view instead of serving the cached copy.

#### Plan with the assistant

The **plan** tab starts with an "ask the assistant" panel. Each question in it opens the chat with that question in the message box, so you can edit it before you send it. Any page can do the same with a link to `/?ask=<question>`. In the chat you can:

- **Check the plan.** "Am I on track?" reads the plan tab's figures (`planning_get`): allocation against target, the locked holdings, goals, emergency fund, debts and cashflow. Monthly expenses or a monthly contribution you have not entered are reported as not set, so the assistant asks for them or leaves them out instead of treating a blank as a missed goal. The monthly contribution is an amount you plan to invest; it is not listed as a goal.
- **Change the plan.** "Set my target to 70% equity, 20% bonds, 10% cash", "my expenses are now RM 4,000 a month", "add my car loan, RM 20,000 at 3%" or "lock my ASB fund" saves the change at once (`planning_update`). The reply lists each change as before → after. Say "undo that" to put the old values back. A target model that does not total 100% is refused and nothing is saved. To get a target model suggested, ask the assistant to tailor one: it asks about your situation, proposes a split, and saves it only after you agree.
- **Plan trades.** "What should I buy this month?" spends your monthly contribution (or an amount you give) on the buckets below target and sells nothing. "Full rebalance plan" buys and sells every bucket to its target and warns that sales can realise gains. The assistant places none of these trades.

  - **What it proposes.** Only holdings in your live moomoo account. A locked holding, or a fund you track only in Ghostfolio, is never proposed, because no order can reach it. Each bucket's amount is split by size over its three largest broker holdings and rounded down to whole lots; ask for more or fewer. You can also name the symbols to use ("put this month's money into VOO and BND"). The bucket's amount is then split equally over the ones you named, and any the broker cannot trade are reported with the reason. A symbol the broker account does not hold needs its bucket, which the assistant supplies. Short-term US Treasury funds always go in bonds.
  - **Whole board lots.** Each trade gives the share count, the price and its currency, the exchange rate to your base currency, and what those shares come to in both currencies. The share count is always a whole number of board lots: single shares for US listings, lots of 100 on Bursa Malaysia (`.KL`), where an odd lot goes to a separate, thin market. A sale leaves an odd lot you already hold where it is. Money that buys no whole lot is reported as unallocated; it is not spread into fractions.
  - **Leftover money.** Rounding down leaves money over. It buys one more lot at a time, first of whichever of those largest holdings is furthest behind its part of the split, then of the bucket's next-largest holdings, until what remains is less than any lot costs. One of the largest holdings that still gets no lot is reported with the cost of one lot. The leftover stays in its own bucket, and money beyond what the buckets are short of their targets is not spent, so the plan never buys past a target. For example, RM 2,000 over a book led by NVDA, MSFT and TSM buys one TSM and one NVDA, then one PLTR with the remainder, and leaves about RM 3; MSFT, at RM 2,068 a share, is reported as out of reach. The plan states this rule with its trades.
  - **Markets without a known lot size.** Hong Kong and Singapore set the board lot per stock, and the app has no source for it. A holding or a named symbol on any market other than the US and Bursa Malaysia is left out of the trades and reported as `lot_size_unknown`. Check its lot in the moomoo app and size that order yourself.
  - **Currency.** The plan lists what the buys come to in each currency next to the cash your live broker account holds in that currency, so you can see how much to convert at the time of purchase. It does not assume the money is already converted.
  - **Data age.** The plan states when the holdings and prices were read. Prices are the tracker's and Yahoo's, which are delayed; the exchange rate is cached for up to an hour. Check the live quote before placing an order. If moomoo cannot be reached, the plan proposes nothing and says the broker is unavailable.

  To trade, ask for one order at a time; orders go through the normal trading tools and their confirmations.

**edit plan** (page header, or the plan tab) opens a side panel for targets, locked holdings, cash reserve, debts and monthly cashflow. Targets must add up to 100% before **save plan** is enabled; **scale to 100%** rescales them proportionally. Cancel or Esc discards the edits.

If you list expenses under monthly cashflow, their total replaces **monthly expenses** everywhere, including the emergency fund target (expenses times **months to hold**). Listed savings replace **invest / month** in the monthly surplus in the same way. Listing only income changes neither.

#### Locked holdings

A locked holding is one you cannot or will not trade, such as a pension. It still counts toward net worth. The plan leaves it out of everything else: allocation percentages and targets, the largest-position and over-20% figures, and rebalance trades are all worked out on your investable assets, which is net worth less the locked holdings. The plan tab shows the locked total once, under the allocation rows.

The KWSP/EPF pension (Ghostfolio symbol `GF_KWSP`) is locked by default. To change the list, open **edit plan** and pick holdings under **locked holdings**, or tell the assistant ("lock my ASB fund", "unlock KWSP"). Emptying the list counts every holding again.

### Orders

`/orders` has two tabs, kept in the URL like the portfolio page (`/orders`, `/orders?tab=approvals`). The **approvals** tab shows a count when proposals are waiting. **refresh** reloads both tabs; while the page is visible it also reloads every 30 seconds.

**Active** lists today's working orders on every moomoo account except IPO accounts: symbol, side, type, filled over total, price (limit, trigger or trail, whichever the type uses), time in force, session, status, account and when it was created. A live account's orders carry a red **real** marker. An order placed from the approval queue links back to it under **from**. Finished orders (filled, cancelled, failed, deleted) are left out; the api decides which statuses count as finished (`GET /trade/orders?active_only=true`). An account whose orders cannot be read shows a warning above the table instead of looking empty. Order ids, account ids and remarks are under **Technical details** on each row.

**cancel** asks first in a dialog that names the order and the account. For a live order the dialog says it is a live order at your broker.

**new order** opens the order ticket. Pick the account (the picker is hidden when you have one), symbol with its market prefix (`US.NVDA`, `HK.00700`), side, quantity and order type. The ticket shows only the fields the type uses and only the choices the account allows, and names the first rule the order breaks before you can send it. Then either:

- **place now** sends it straight to moomoo. On a live account the button reads **place live order now** and a second dialog spells out the order (side, quantity, symbol, type and prices, time in force, session, account) and says it is a LIVE order with real money.
- **add to queue** puts it in the approval queue to approve later.

**Order types, time in force and session**

| Order type | Needs | Paper accounts |
|---|---|---|
| limit (`NORMAL`) | limit price | yes |
| market (`MARKET`) | nothing; regular hours only | yes |
| stop (`STOP`) | trigger price | no |
| stop limit (`STOP_LIMIT`) | trigger and limit price | no |
| market if touched (`MARKET_IF_TOUCHED`) | trigger price | no |
| limit if touched (`LIMIT_IF_TOUCHED`) | trigger and limit price | no |
| trailing stop (`TRAILING_STOP`) | trail as a percent (`RATIO`) or a price amount (`AMOUNT`) | no |
| trailing stop limit (`TRAILING_STOP_LIMIT`) | trail plus the limit spread from the trailed stop | no |

Time in force is `DAY` or `GTC` (good till cancelled); paper accounts take `DAY` only. Session applies to US stocks only: `RTH` (regular hours), `ETH` (pre- and post-market), `OVERNIGHT` and `ALL`. A market order runs in regular hours only. `OVERNIGHT` and `ALL` take limit orders only and are not available on paper accounts. Other markets have no session choice. The api enforces all of these and answers a broken rule with 422; the ticket and the queue check the same rules first.

**Approvals** is the queue. Each waiting proposal shows the order, the account, where it came from, when it expires (24 hours after it was queued) and the reason it was proposed. Proposals that are not acted on expire.

- **approve** opens a dialog that spells out the order, the same way as the ticket's live dialog; a live proposal's button reads **approve live** and the dialog says LIVE. Confirming places the order with the remark `q:<proposal id>`, so it can be traced from the Active tab.
- **edit** opens the ticket on the proposal. Quantity, type, prices, time in force and session can change; account, symbol and side stay as proposed.
- **reject** removes it from the queue at once. **reject with a reason** first asks why, in up to 300 characters; the reason is shown with the order under **last 7 days** and on the brief that proposed it.

If an order was edited after you opened its confirmation, for example in another tab, approving it sends nothing and asks you to review the new terms.

Below the waiting proposals, **last 7 days** lists what happened to recent ones: submitted, rejected, expired or failed.

Proposals come from five places:

- **The order ticket** (**add to queue**).
- **The chat.** Ask the assistant to queue an order ("queue a limit buy of 10 NVDA at 120 for tonight"). It uses `trade_propose_order`, which places nothing and needs no confirmation phrase. The assistant is told to propose rather than place anything meant to run overnight.
- **Research debates**, when **Settings → trading → Queue an order after a debate** is on. After a debate rates a stock buy or strong buy, a limit buy at the last price is queued for the amount you set (shares = amount ÷ last price, rounded down; nothing is queued if that is under one share). Sell queues the whole position and reduce queues half of it, both as limit sells at the last price; with no position nothing is queued. Hold queues nothing. All are `DAY`, regular hours, on the account you choose there (by default, the paper account for the stock's market). The proposal's reason quotes the rating and the confidence.
- **Algo strategies** with **Require approval** on (the switch on the strategy page, off by default). Each signal queues a paper market order (`DAY`, regular hours) instead of being placed; approving it sends it to the paper account for the stock's market, and the signal shows **queued for approval** with a link to the queue. While a same-side proposal from the strategy is waiting, later signals do not queue another. The kill switch and the daily order cap still apply first. Orders placed from the queue are not counted toward the strategy's pyramid limit or its daily order cap.
- **Briefs**, when **Settings → briefs → Queue orders for approval** is on. All are limit orders at the last price, in whole board lots, on the account chosen under Settings → **trading** (by default, the paper account for the stock's market). Locked holdings are skipped.
  - The approval card shows the reason from the most recent finished brief that made the same call on that stock. If another brief repeats the call while the order is waiting, only the reason changes. Your edits, the account and the expiry stay as they were. Once submission starts or the order is decided or expired, a repeat leaves it alone.
  - If a later brief changes the call, for example from sell to hold, the waiting order expires with the reason **Superseded by a later brief**. An order already being placed or sent is left alone.
  - A trim queues a third of the shares that account holds and a sell queues all of them, up to what moomoo says can be sold.
  - Every call in a brief already has a [debate that agrees](#recommendations-and-debates), so queueing an order starts none.
  - The size of a buy or add comes from **invest / month** in your portfolio plan. If that amount is unset or zero, or the plan allocates nothing to the stock, the brief queues no purchase. That amount is one budget for the calendar month, in the timezone set under Settings → **notifications**. Every buy a brief queued this month counts against it while it waits, is being submitted or has been sent. One you reject, or that expires or fails, gives its share back. Once the budget is used up, further buys are not queued. Purchases you make yourself, in the app or in moomoo, are not counted. If Ghostfolio's holdings can't be read, buys wait and sales go on.
  - A buy is capped by moomoo's cash buying limit (the account's cash in that currency when moomoo gives none), less what buy orders and proposals waiting in the same market already reserve. If one of those has no price, nothing is queued.
  - A call is skipped while any order or proposal for the same stock is waiting, whichever side it is on.
  - The quote must be at most 20 minutes old during trading. Outside trading hours it must be from near the latest close, or near the end of the morning session during a lunch break. After an early close, on an exchange holiday, or for a stock that last traded well before the close, the price is used only if it is from the market's last session and Yahoo Finance's price for that session is within 1% of it. Calls waiting for a price are tried again every 5 minutes until the stock's market has traded one full session after the call, and for at least a day. A long exchange holiday does not use up that time, up to 14 days.

**The overnight flow.** The US session runs while it is night in Malaysia. Orders get proposed during the day, you approve them in the evening, and they go to moomoo at once with their time in force and session. moomoo MY holds US orders placed while the market is closed and releases them at the open; `GTC` and conditional orders (stop, trailing, if-touched) also wait on moomoo's servers. Nothing in this app has to stay running overnight.

### Chat tool catalogue

#### What the assistant can do (`/tools`)

Type `/tools` to see the tools and shortcuts available to the selected agent, grouped by purpose. The guide costs nothing and makes no model call. Before an agent is configured it shows the app’s capabilities. Click an example to put it in the composer, choose a shortcut, or just ask in your own words.

| Group | Use it when you want… |
|---|---|
| **Portfolio** | how your investments are doing: today's move, performance over time, net worth, whether you hold a symbol, and risk and correlation (MPT). |
| **Broker account** | raw moomoo data: which accounts you have, buying power, positions in one account (including paper), and orders versus actual fills. |
| **Trading** | to place, change or cancel an order, or to queue one for you to approve on the Orders page. Paper by default; placing a live order needs the exact confirmation phrase the assistant gives you, queueing one does not. |
| **Market data** | a price now, a chart, or the order book for one symbol. |
| **Research** | to dig into one company: what its last earnings really said (`earnings_release`, `earnings_surprise`, `earnings_call_transcript`, `estimate_revisions`), DCF valuation, cheapest names on your watchlist, technicals, a full research memo or a sharp first-principles question. |
| **Agent research runs** | a rated verdict from the multi-agent pipeline. Watch it here ("run the agents on NVDA") or start it in the background and get notified ("research AMD in the background"). Ask "is it done?", "what did the agents conclude?" or "how has my thesis changed?" afterwards. The assistant also runs one on its own before it recommends a buy. |
| **News & web** | why a stock moved (ticker plus macro and peer news), news on a theme or sector, or up to three web searches per message. Finance, the economy, investing and money tools search immediately. For other topics, review the query and select **search the web** to approve it once. |
| **Watchlist** | to see, add or remove watchlist symbols. |
| **Alerts & reminders** | a price alert (above, below, or a big daily move) or a timed reminder, delivered by email and push. |
| **Algo trading** | to list or backtest your strategies, see recent signals, or flip the kill switch. |
| **Ghostfolio tracker** | net-worth views across every account Ghostfolio tracks: allocation, dividends, contributions, benchmarks. Available views depend on the connected server. |
| **Utilities** | a currency conversion, or what the AI has cost you. |

Optional shortcuts include `/investment-research <symbol>`, `/investment-team <symbol>`, `/deep-company-series <symbol>`, `/management-deep-dive <person> <symbol>`, `/news-pulse <symbol>`, `/thesis-tracker <symbol>`, `/dyp-ask <question>`, `/technical-analysis <symbol>` (alias `/ta`). `/thesis-tracker` shows up to 20 past attempts, confidence trend and staleness after 21 days. This history cannot satisfy the seven-day verdict rule. `/dyp-ask` uses the lightweight question preset and works without a ticker.

The guide's text lives in `apps/web/server/llm/tool-catalog.ts`. `tests/unit/tool-catalog.test.ts` and the typecheck fail when a tool has no catalog entry, so a new tool cannot ship without its "use it when" line.

#### Debate before a buy

Before the assistant tells you to buy or add to a specific stock, or sizes a new buy, it backs the call with an agents debate verdict for that ticker. You do not have to ask for a deep dive.

- **What triggers it.** An actionable recommendation: "buy X", "add to X", naming X as the pick, or sizing a buy. A price, a valuation, a chart, news, a screen ranking, a hold or sell call, a rebalance plan's bucket split, and broad index, bond or money-market funds do not. If you have already decided and ask for the order to be placed, it places the order (after the usual confirmation) with no debate.
- **Reuse.** The assistant looks for an existing run before it starts a debate. A completed run for the ticker that finished 7 days ago or less is reused and quoted with its age. An older or failed run, or one that predates the company's latest earnings or material news, is replaced by a new debate.
- **Cost and time.** A debate takes minutes, not seconds, and costs many times a normal reply. Before it starts one, the assistant says so in one line, so you know why the reply is waiting. The assistant forms its view with the fast tools first and debates only when that view is buy or add. A screen never starts one debate per row: it shortlists, then debates only its top pick, one debate per turn. Other survivors are listed as "candidates, not debated". If the verdict rejects the buy, it says so and offers to debate the next candidate.
- **What you see.** The debate card runs in the reply and lists each step as it starts. When the run ends, the card shows the rating, the rating the agents reached first if the valuation capped it ("capped from buy") with the cap's reason, the bull case and the bear case, the Risk Judge's rationale, and a link to the run page. The percentage beside the rating is the confidence judge's probability that the call holds over the next 7 trading days (a buy beats SPY by more than 0.5 percentage points, a hold stays within 1 point of SPY, a reduce or sell trails by more than 0.5). It is not conviction in the long-term thesis. A run whose judge returned no number shows "no confidence score". When the run ruled on your own position, the card also shows that verdict as "For your position" with Add, Hold, Trim, Sell all or Do not add. A long rationale is shortened to its key points on the card; the run page has the full text. The recommendation states the rating and its one-line reason, a cap and why when there was one, the bull and the bear case in a line each, the percentage named as a 7-trading-day probability, and a link to the run. If the verdict is hold, reduce or sell where the assistant leaned buy, the reply says so at the top and follows the verdict, or names what the debate missed and labels the call as against the debate.
- **When the debate fails.** The reply says so, and either gives no recommendation or labels it "not debate-backed".
- **What the assistant reads.** `agents_debate` and the default verdict view of `research_get` return the same verdict for a run, built from what the run stored: the rating; the owner verdict (add, hold, trim, sell or do not add for your own position) when the run was given your context; the pre-cap rating and the veto reason when the valuation capped it; the confidence, what it measures, and why it is missing when it is; the valuation; the bull case, the bear case and the risk analyst who dissented from the rating, each cut to the sentences that carry the most figures; the rationale cut the same way to about 1,500 characters. Each excerpt is the speaker's own argument, word for word. A sentence that restates an opponent ("The bull says…", a quoted claim) is left out, and a sentence that opens on "But", "So", "That" or the like is kept only with the sentence it answers. A speech written as plain paragraphs, with no headings or bullets, is cut to one unbroken passage instead of separate sentences. The verdict also carries the run's status and age in days; and the run page's address. Runs stored before the debates were recorded have no bull case, bear case or dissent. For those the verdict says so and gives the research manager's summary of both sides. `research_get(view="verdict")` by symbol returns the latest completed run. A newer attempt that failed or is still running is reported beside it and does not replace it. The symbol matches with or without its market prefix (`AMZN` finds a run stored as `US.AMZN`).

  The verdict's `valuation` has one of four states:

  | `valuation.status` | Meaning | What it carries |
  |---|---|---|
  | `valued` | A DCF fair value exists. | Fair value, price, margin of safety, data quality |
  | `multiples_only` | The DCF was skipped (for example, on negative free cash flow), so there is no fair value. The stock was still priced on multiples. | The run's reason, price, current P/E, P/B, P/S and P/FCF, and the stock's own historical multiples, where the run stored them |
  | `discarded` | A DCF ran and its result was thrown out. | The reason, price, and the same multiples |
  | `unavailable` | The valuation failed or was never stored. | The reason |

  The assistant is told to report `multiples_only` and `discarded` as "no DCF fair value, and why", with the multiples, and not as an unvalued stock.

These rules are instructions to the model in the chat system prompt and the tool descriptions, not a hard check in code, so a model can still miss one. If you have edited the chat system prompt, see **Defaults** under [Editable prompts](#editable-prompts).

#### Reply style

Replies lead with the answer and skip the preamble, the restated question, the list of tools used, repeated caveats and generic disclaimers. Numbers keep their units and currencies, and caveats that matter (currency basis, partial coverage, screen gaps, a failed debate) stay, stated once. Three or more comparable items come back as a table. Research memos (`/investment-research`) and first-principles answers (`/dyp-ask`) keep their sections.

#### Developer reference

The assistant chooses automatically from up to 51 tools using their descriptions. The 50 native tools live in `apps/web/server/llm/tools.ts`. The default chat system prompt is `CHAT_SYSTEM_DEFAULT` in `apps/web/server/lib/prompts/defaults.ts`; `apps/web/server/llm/chat-context.ts` appends the runtime block to it. A unit test (`tests/unit/chat-prompt-tool-names.test.ts`) fails when the prompt or a slash command names a tool that no longer exists.

| Group | Tools |
|---|---|
| market | `market_kline`, `market_snapshot`, `market_order_book` |
| watchlist | `watchlist_list`, `watchlist_add`, `watchlist_remove` |
| news / web | `news_pulse` (stock news + the macro/sector context behind a move), `search_web` (requires a topic, with optional `kind="news"` for recent coverage) |
| broker (moomoo) | `trade_accounts`, `trade_account_overview`, `trade_portfolio`, `trade_orders`, `trade_fills` (today by default, pass `start`/`end` for history), `trade_place_order`, `trade_propose_order` (queues an order for approval; places nothing), `trade_modify_order`, `trade_cancel_order` |
| portfolio | `investment_portfolio`, `investment_performance`, `holdings_context`, `portfolio_performance`, `portfolio_mpt_analysis`, `convert_fx`, `planning_get` (the plan tab), `planning_update` (changes the plan), `portfolio_rebalance_plan` (trades to reach the target; places nothing) |
| research | `agents_debate`, `research_start`, `research_get` (verdict and status by default, `view="history"` for thesis history), `investment_research` (memo presets or `preset="question"`), `value_stock`, `value_screen`, `technical_analysis`, `earnings_release` (latest SEC 8-K press release), `earnings_surprise` (actual vs consensus), `earnings_call_transcript` (prepared remarks + analyst Q&A), `estimate_revisions` (how consensus moved; revenue consensus per print) |
| Ghostfolio | `ghostfolio_read` takes a `view` from the advertised read-only set and optional `args` for that view. |
| algo (paper only) | `algo_list`, `algo_backtest`, `algo_recent_signals`, `algo_state`, `algo_kill`, `algo_unkill` |
| alerts / reminders / usage | `alert_create`, `alert_list`, `alert_cancel`, `reminder_create`, `reminder_list`, `reminder_cancel`, `usage_summary` (also Alpha Vantage requests left today) |

### Safety rails

- Live (REAL) orders need `ALLOW_LIVE_TRADING=true` on the api **and** a typed confirmation phrase in the chat turn. The phrase must match whole: a typed `@ 150` does not confirm an order at 15, `LIVE CANCEL 1234` does not cancel order 12, and a phrase that leaves out a field you typed (a `QTY` or `TRIG`) is refused. A phrase sends one order for good: retrying the same message later, even after a restart, does not send it again. A comma inside a number does not end the phrase, so `@ 1,000` does not confirm `@ 1`. Each phrase places one order: a second call in the same reply, or **retry** on that reply, is refused with "already used", so a retry after an error cannot buy twice. To send the same order again, type the phrase again in a new message. If the api refuses the order outright (for example, over the cap), the phrase can be used again; after a timeout it cannot, because the order may have reached the broker, so check today's orders first. The chat waits up to 2 minutes for an order call to answer. Placement and modification both count against `MAX_DAILY_LIVE_NOTIONAL_USD`. The cap is checked and the order sent as one step, so two orders sent at the same time cannot both use the same room under the cap. The cap counts the REAL orders on the account the order is for, not all your REAL accounts together. Orders without a limit price are valued at the last trade, or at their stop trigger when that is higher (a BUY STOP above the market fills near its trigger), for both the new order and stop orders already open.
- Orders placed from the Orders page (ticket **place now**, or **approve** in the queue) go through the same api route as the chat, so `ALLOW_LIVE_TRADING` and `MAX_DAILY_LIVE_NOTIONAL_USD` apply to them too. The confirm dialog that spells out the order stands in for the typed phrase. The cap values every order type: trailing orders at the last trade plus the trail, if-touched orders at the higher of the trigger and the last trade.
- Approving a proposal first claims it (pending → submitting in one database update), so a double click or a second tab cannot place it twice. If moomoo refuses the order, the proposal goes back to pending with the reason shown, to fix or retry. If the reply is lost (a timeout), the app looks for an order carrying the proposal's remark before deciding: found, it is marked submitted; not found, it is marked failed and says to check Active before queueing it again. A proposal left in submitting (the web restarted mid-approval, say) shows **stuck placing** on the Approvals tab once it has sat there five minutes, longer than any approval can take. **Check moomoo and resolve** looks for an order carrying its remark in today's orders and the order history: if there is one, the proposal is marked submitted; if not, it goes back to pending to approve again. If moomoo can't be reached, the page offers to mark it failed instead, never pending, because the order may exist; check Active before queueing it again.
- The algo scheduler never places live orders; its approval-queue proposals are always paper.
- Debates on an API key can't start or resume once the [daily spending limit](#daily-spending-limit) is reached. A debate backtest checks it before every pair, but its own cost isn't recorded, so it doesn't count towards the limit.
- Algo strategies run in an AST-validated sandbox: no imports beyond math/numpy/pandas/statistics, no dunder or `_private` names, no pandas/numpy file IO methods (`read_*`, `to_*`, `np.load`, ...), and no reaching a system module through an allowed one (`statistics.sys`, `from pandas.io.common import os`). The same rule applies to attributes, dotted imports and `from` imports, and the runtime's import hook checks it again. Relative and `*` imports are refused. Every backtest and every live `on_bar` call runs in a child process with a wall-clock limit (`ALGO_BACKTEST_TIMEOUT_SEC`, `ALGO_STRATEGY_TIMEOUT_SEC`), so a runaway loop is killed and reported instead of stalling the api. The scheduler only ever places paper orders. Each live tick reads bars at the strategy's cadence (`1h` reads 60-minute bars); backtests always use daily bars. A tick that fails before the strategy decides (klines, compile, position query, `on_bar`) is recorded as an `ERROR` signal; a paper account whose positions cannot be read counts as a failed query, not as holding nothing. A BUY whose sizing comes to 0 shares (for example `fixed_cash` below one share's price) is recorded as blocked and places nothing. An order moomoo accepted still counts against the pyramiding cap if saving its signal fails. After an api restart the pyramiding count is rebuilt from the signal history, so a held position does not get a fresh `pyramiding_max` budget, and each strategy's next tick is timed from its newest signal, so a deploy does not make a `1d` strategy decide twice in a day. A strategy that comes due while its market is closed runs at the next open. While an earlier BUY is still unfilled at the broker, it counts against the pyramiding cap, so it is not bought again; if open orders cannot be read, the tick records an `ERROR` signal and places nothing. In a backtest, percentage and cash sizing buy only what the cash covers after slippage and commission, and sizing below one share buys nothing. The Sharpe ratio is annualised (daily figure × √252), which is what the go-live check expects.
- When OpenD is down, each api call to it makes one connection attempt (at most 20 s) and then fails with 502, or reports `reachable: false` for `/quote/state`. OpenD calls run off the event loop, so the other api routes keep answering.
- The chat's chart (`market_kline`) and quote (`market_snapshot`) tools, and the risk report's price and chart, fall back to Yahoo's delayed data when moomoo refuses the symbol. That happens for markets your moomoo account has no quote permission for (Bursa Malaysia `MY.*` on this account), or while OpenD is down. Daily, weekly and monthly charts fall back; intraday charts (`1m`–`60m`) still fail. The chat reply says the data is delayed from Yahoo. The risk report's price header reads **yahoo · delayed** in place of **moomoo**, and shows the market's currency (`MYR` for `MY.*`, `HKD` for `HK.*`, and so on) rather than always `USD`. moomoo codes map to Yahoo symbols as `MY.1066` → `1066.KL`, `SG.` → `.SI`, `JP.` → `.T`, `AU.` → `.AX`, `CA.` → `.TO`. The web server's other Yahoo lookups (fundamentals, earnings, news) use the same mapping, so they now find those symbols too.
- Valuations are computed in the currency the company reports in. When the quote trades in another currency (an HKD-listed company reporting in CNY) the price series and the market cap are converted at the current FX rate and the result says so (before, the market cap stayed in the trading currency, so HSBC showed a false "market cap mismatch" and P/FCF divided an HKD market cap by USD cash flow); the card labels prices with the ISO code.
- The agent streams **NDJSON** chunks (`run-start`, `node-start`, `node-end`, `tool-call`, `tool-result`, `debate-round`, `risk-debate-turn`, `report`, `valuation`, `decision`, `synthesis`, `final-state`) which the chat + research UIs parse inline.

### Long replies and runs survive the browser

Chat replies and research runs are generated on the server, apart from the page that asked for them. Closing the tab, reloading, or losing the network does not cut them short.

- **Chat.** Reopening a chat while its reply is still generating replays the reply so far and follows it to the end. After a dropped connection the page waits until it is back online, then reattaches once. If that fails too, a card under the thread shows the error with **retry**. An error the server answers with (no agent set up, a server error) is not a dropped connection: the card shows it with its HTTP status. A chat takes one reply at a time. Sending is blocked while a reply is generating, and a send from a second tab puts the text back in the box and follows the running reply. **Stop** ends the generation on the server and keeps the partial reply, marked stopped. Stop cannot recall a request already sent: a tool call that changes something (an order, an alert, a reminder, the watchlist, the kill switch) stopped mid-call says it may still have gone through, so check before retrying. It also works while the chat is still waiting for the first token; on a new chat the page then opens the thread the question was saved to. Stopping from one tab updates every other tab following the reply, and opening another chat stops following the old one. A reply that ended with an error or was stopped, a reply that finished without an answer (an empty completion, the model's output limit, a content filter, or the step limit reached on a tool call), or a question left without a reply (the web container restarted mid-reply) shows the same card, saying which, with **retry**. An error from the provider before the first token is saved with the thread, so a reload shows it too. Retrying does not save the question twice, and the retried reply replaces the failed one, so a reload shows the question once with the new reply. Deleting a chat stops its reply. Hovering a message shows **copy** (the reply's text, without reasoning or tool output), and the newest reply also has **retry**. **Edit** on one of your questions puts it back in the box; sending replaces that question and every reply after it, and a reload shows the edited thread. **Cancel** above the box keeps the thread as it was. A finished tool call folds into one line ("Fetched quote"); a failed one keeps its card and says why. The thread follows a streaming reply unless you scroll up. A new chat is named by the small-tasks agent from its first question (a few words, such as "AMZN Q3 cloud margins"), shown in History once the reply finishes and used as the push title; if that agent does not answer, the question itself stays as the title. The naming prompt is editable in Settings → Prompts (**Chat titles**). To keep long chats cheap, each message sends the model the full text of the thread but tool results only from the previous reply; for older data it calls the tool again.
- **Ghostfolio.** The chat waits at most 3 s for the Ghostfolio MCP server. If the server is down, the reply goes ahead without `ghostfolio_read`, and the connection is retried after 60 s.
- **Research.** Leaving or reloading `/research/<symbol>` does not stop a run. Reopening the page replays its events and follows the rest, and a run started from chat or another tab shows up the same way. While a run is running, the header shows the time elapsed and the step that last reported, with its own tool call. Once the run has ended, the header shows how long the run took ("9 min 46 s") and no activity line. A run that recorded no end time shows no duration. A symbol has at most one running run. Starting another, from the page or from chat, follows the one already running instead. A dropped stream reconnects on its own, and so does a stream that goes silent for 45 s (the server pings every 15 s). After repeated failures the page shows **connection lost** with **reconnect**, separate from the run's own status. The api sends heartbeats during long silent steps, and a run whose upstream goes quiet for 4.5 minutes ends as failed rather than hanging. A run whose start cannot reach the api ends as failed. If the web or api restarts mid-run, the run ends as failed. **Cancel** stops a running run; a run that finished first keeps its result. If the cancel request fails, the error shows next to the button. **Resume** continues a failed or cancelled run from its last checkpoint with the same options, and its events continue the same timeline. The button is disabled while the resume request is pending, and a completed run cannot be resumed.

### Research pipeline

One `/research/<symbol>` run flows through the TradingAgents LangGraph: four analysts pull from their own data sources, two researchers debate, the trader proposes a transaction, three risk personas debate the proposal, the portfolio manager calls it, and the decision lands as either a paper or (gated) live order on moomoo.

The four analysts run at the same time. No analyst reads another's report, and each keeps its own conversation and tool loop, so the stage takes about as long as its slowest analyst. The run page shows all four as started together, and each finishes on its own. The DCF valuation is computed alongside them. Before the debate, the run page states how the stock was valued in one line: a DCF fair value was computed, the run has multiples only and why the DCF was skipped, or no valuation is available and why. When the valuation caps the rating, the veto shows on the timeline with the reason. Everything after the analysts runs in order, because each speaker answers the one before it: bull then bear, the Research Manager, the Trader, the three risk personas in turn, then the Portfolio Manager. Each speaker has its own step on the run page. The debaters' steps sit above the debate they speak in, and a debater shows as running again while it writes a later round. A step opens only when it holds something the page does not show elsewhere: its tool calls, its report or a one-line summary. The Portfolio Manager's step (named Risk Manager on the page) stays running until the confidence judge has scored the call. In chat, the debate card lists a debater once however many rounds it speaks. A run makes up to four calls at once to the analysts' agent, so a provider with a low rate limit may throttle the analyst stage. If one analyst fails, a resumed run redoes only the analysts that had not finished.

```mermaid
flowchart LR
    %% ───── Data sources ─────
    subgraph SRC["📡 Data sources"]
        direction TB
        MOOMOO["moomoo OpenD<br/>klines · watchlist"]
        STOCK["stockstats<br/>50+ indicators"]
        YAHOO["Yahoo Finance<br/>balance sheet · income statement<br/>fundamentals · insider txn<br/>earnings vs consensus"]
        SEC["SEC EDGAR<br/>8-K earnings releases<br/>quarterly cash flow (XBRL)"]
        SEARCH["Yahoo Finance · Malay Mail<br/>Brave / Tavily backup"]
    end

    %% ───── Analyst Team ─────
    subgraph ANL["🔬 Analyst Team (run in parallel)"]
        direction TB
        MA["Market Analyst"]
        FA["Fundamentals Analyst"]
        NA["News Analyst"]
        SA["Social Analyst"]
    end

    %% ───── Researcher debate ─────
    subgraph RES["⚖️ Researcher Team"]
        direction TB
        BULL["Bullish Researcher"]
        BEAR["Bearish Researcher"]
        BULL <-. "debate<br/>(max_debate_rounds)" .-> BEAR
    end

    TRADER(["💼 Trader<br/>transaction proposal"])

    %% ───── Risk debate ─────
    subgraph RISK["🛡️ Risk Management Team"]
        direction TB
        AGG["Aggressive"]
        NEU["Neutral"]
        CON["Conservative"]
        AGG <-. "risk debate<br/>(max_risk_discuss_rounds)" .-> NEU
        NEU <-. " " .-> CON
    end

    MGR{{"👔 Portfolio Manager<br/>final decision"}}

    %% ───── Execution + side systems ─────
    subgraph EXEC["⚡ Execution"]
        direction TB
        PAPER["moomoo paper<br/>(SIMULATE)"]
        LIVE["moomoo live<br/>(REAL — gated by<br/>daily $ cap)"]
    end

    DB[("Postgres<br/>langgraph checkpoints<br/>agent runs · decisions<br/>algo state · chat")]
    UI{{"Nuxt 4 + ai-sdk UI<br/>NDJSON stream<br/>chat · research · algo"}}
    GFMCP["Ghostfolio MCP<br/>(BYO endpoint)"]
    GF["Ghostfolio<br/>cross-broker holdings"]

    %% ───── Flow ─────
    MOOMOO --> MA
    STOCK --> MA
    YAHOO --> FA
    SEC --> FA
    SEC --> NA
    SEARCH --> NA
    SEARCH --> SA

    MA --> RES
    FA --> RES
    NA --> RES
    SA --> RES

    RES == "buy / sell evidence" ==> TRADER
    TRADER == "transaction proposal" ==> RISK
    RISK == "risk-adjusted plan" ==> MGR
    MGR == "BUY / SELL / HOLD" ==> EXEC

    ANL -. "reports + state" .-> DB
    RES -. " " .-> DB
    TRADER -. " " .-> DB
    MGR -. " " .-> DB

    UI <== "streams research run" ==> ANL
    UI <-. "holdings tools" .-> GFMCP
    GFMCP <--> GF

    %% ───── Styling ─────
    classDef src fill:#fff7d6,stroke:#d4b400,color:#5a4500
    classDef anl fill:#fbf3df,stroke:#caa84a,color:#3a2f00
    classDef bull fill:#dcfbe6,stroke:#3aa860,color:#0e3a1c
    classDef bear fill:#fde0e0,stroke:#c44d4d,color:#4b1010
    classDef trader fill:#ece1ff,stroke:#7c4ed1,color:#241144
    classDef risk fill:#e8f0ff,stroke:#5a7bd6,color:#15224a
    classDef mgr fill:#dde7ff,stroke:#3a5fcc,color:#0f1f4a
    classDef exec fill:#d6ecff,stroke:#2f6fdc,color:#103366
    classDef our fill:#f3f4f6,stroke:#888,color:#222

    class MOOMOO,STOCK,YAHOO,SEARCH src
    class MA,FA,NA,SA anl
    class BULL bull
    class BEAR bear
    class TRADER trader
    class AGG,NEU,CON risk
    class MGR mgr
    class PAPER,LIVE exec
    class DB,UI,GFMCP,GF our
```

**Role overview**

| Role | What it does | Inputs |
| --- | --- | --- |
| **Market Analyst** | Reads price + computes indicators (MACD, RSI, SMA family, …). | moomoo k-lines → `stockstats` |
| **Fundamentals Analyst** | Walks balance sheet / cashflow / income statement / insider activity. | Yahoo Finance (via Nuxt `/internal` proxy) |
| **News Analyst** | Reads stock, peer and market news. | Yahoo Finance and Malay Mail Money for Malaysian market news |
| **Social Analyst** | Assesses sentiment around the stock. | Company news from Yahoo Finance |
| **Bull / Bear Researchers** | Debate the analyst reports for `max_debate_rounds` turns. | Analyst reports |
| **Research Manager** | Judges the bull/bear debate and writes the investment plan with a direction. | Debate + analyst reports |
| **Trader** | Turns the plan into a concrete proposal (direction, sizing rationale). | Investment plan + analyst reports |
| **Aggressive / Neutral / Conservative Risk** | Debate the trader's proposal from three risk stances. | Proposal + reports |
| **Portfolio Manager** | Authorises BUY / SELL / HOLD with reasoning. | Risk debate + proposal + analyst reports |
| **Confidence judge** | Reads the whole debate and the final call, then states the probability (0–100) that the rating is right over the next 7 trading days, scored the same way the backtest scores it (against SPY, from the first close on or after the trade date). A debate backtest reads today's fundamentals, filings and news even for a past date, so its results are flattered by hindsight and are not evidence that the method works; the api returns that warning with them. Pairs that fail, or whose 7 trading days have not passed, are counted as errors and left out of the averages. A failed or unreadable reply stores no confidence rather than a placeholder. | Debate + decision |
| **Execution** | Places nothing. The rating is stored as the run's decision. With **Settings → trading → Queue an order after a debate** on, a buy, sell or reduce rating *proposes* an order in the approval queue on `/orders`, which you approve or reject (see [Orders](#orders)). | Manager decision |

Each run starts fresh: agents do not carry lessons from past decisions into later runs. Upstream's prompts tell the Bull, the Bear, the Research Manager, the Trader and the Portfolio Manager to learn from reflections on past trades, and hand them a memory that this app never fills. Asked for lessons it did not have, one run's Bull wrote "I've been burned before". The default prompts for those five roles therefore drop that wording and say instead that the role has no record of earlier debates or decisions and must not write as if it remembers any. `{past_memory_str}` is still an allowed placeholder for those five prompts, so a prompt saved under Settings → Prompts that uses it keeps working; it is filled with a fixed sentence saying nothing is on record. A saved prompt keeps its own wording, so reset any of those five you saved earlier to get the new default.

The extra context is the deterministic valuation and, on runs started from this app, the owner's position (see [Deciding for the owner](#deciding-for-the-owner)). It is computed while the analysts work, and the debate waits for it. Its summary is appended to the prompt of every node from the Bull Researcher to the Portfolio Manager, after whatever text Settings → Prompts has saved for that node, so an edited prompt receives it too. The analysts do not see it.

The run says how the valuation went in a `valuation` event before the first debate turn, and stores the same two fields under `valuation` in the run's final state:

| `status` | Meaning | `reason` |
|---|---|---|
| `ok` | A DCF fair value was computed. | `null` |
| `multiples_only` | The engine ran but skipped or discarded the DCF (non-positive free cash flow, a bank or insurer, a fair value outside the band a DCF can resolve). The debate gets the multiples and is told there is no DCF target. | The engine's reason |
| `unavailable` | The data fetch or the computation failed. The debate is told no fair value exists and not to invent one. The run continues. | The error message |

A resumed run computes the valuation again and sends the event again.

Every node in the table from the Market Analyst to the Portfolio Manager sends a `node-start` event when it starts work and a `node-end` event when it has written its output. The stream names the Portfolio Manager `Risk Manager`. The analysts all start together, so their four `node-start` events open the run. Each debate node sends its `node-start` when it is called, before its model has answered, so the page can show which node is working. A debater that speaks in more than one round sends one `node-start` and one `node-end` for each turn. `node-end` carries a `summary`: the first line of prose the node wrote, as plain text, at most 200 characters. A resumed run sends these events only for the nodes it runs again.

Upstream TradingAgents gives the Trader and the Portfolio Manager only the plan and the debate, so a fact no debater repeated never reached the final call. This app appends the four analyst reports to their input, with an instruction to check the debate against them. The reports are prompt input only and are not saved into the trader plan or the decision.

Each debater reads the debate so far once. Upstream's prompts for the Bull, the Bear and the three risk debaters send the debate history and then the latest arguments again, which the history already ends with. The default prompts for those five roles send the history only. `{current_response}` and the three `{current_..._response}` placeholders are still allowed in a prompt saved under Settings → Prompts.

Most of a run's input tokens are the four analyst reports, which are sent whole to all eight nodes from the Bull Researcher to the Portfolio Manager. A longer report therefore costs eight times its length in the debate.

#### Deciding for the owner

Upstream TradingAgents rules for a short-term trading desk. Every run started from this app (the chat's debate and the research page) also tells the debate who it is deciding for. A direct call to the api without `owner_context`, and a backtest, run as before.

When a run starts, the web app reads the accounts and sends an `owner_context` object. The api validates it and rejects a malformed one with 422.

| Field | Content |
|---|---|
| `position.status` | `held`, `not_held`, or `unknown` when the accounts could not be read. The debate is told not to assume either way on `unknown`. |
| `position.quantity`, `market_value`, `currency`, `weight_pct`, `unrealized_pnl_pct` | Present on a held position. The weight is the share of investable assets from the tracker. |
| `base_currency`, `investable_total` | From the tracker. `null` when it cannot be read. |
| `monthly_contribution` | From the planning settings. `null` when it was never set. |
| `notes` | Your saved chat memories (see [Chat memory](#chat-memory)), at most 30 of 240 characters each. |

A failed read never blocks a run: the part that failed is sent as `null`. The object is stored in the run's `config`, so a resumed run decides for the same owner it started with.

The api turns the object into an `## Owner Context` section and appends it, after the valuation, to the prompt of every node from the Bull Researcher to the Portfolio Manager. The analysts do not see it.

The section has one line for every value, whether or not the run has it. A missing value is written as `unknown` and the debate is told not to assume, estimate or invent a figure for it. Without a monthly contribution the debate is told not to state an amount and not to work out a position weight after a contribution. With no saved memories it is told not to attribute any preference or past decision to you. A line left out reads to a model as room to guess: one run with no contribution on record wrote that "a normal monthly contribution" would take the position to 1.5%–2%. Set **invest / month** in the portfolio plan to give the debate the real amount. The amount is in your base currency. The debate is told which currency that is when it differs from the position's, and when the base currency could not be read (Ghostfolio unreachable) it is told not to compare the amount with the position at all.

The Research Manager, the Trader and the Portfolio Manager also get the **owner mandate** after the owner context. It is the `Owner mandate` prompt under Settings → Prompts, so how the debate must rule for you is your text, not code. The default says you accumulate for the long term and add money monthly, that concentration and currency exposure are weighed as real risks unless one of your saved memories records the risk as intentional or accepted, and that you do not use stop-losses, tranche ladders, price-trigger exits or options. It asks for one of five answers with reasons, and says Hold is a complete answer, which upstream prompts discourage. It asks for the position weight after adding only when the owner context states the monthly contribution. Both sections are appended after whatever text is saved for a node, so an edited node prompt receives them too.

The mandate asks for the verdict on a line of its own, and the `decision` event carries it as `owner_verdict` when the Portfolio Manager wrote one. The existing `rating` then follows it:

| `OWNER VERDICT` line | `owner_verdict` | `rating` |
|---|---|---|
| `ADD` | `add` | `buy` |
| `HOLD` | `hold` | `hold` |
| `TRIM` | `trim` | `reduce` |
| `SELL` | `sell` | `sell` |
| `DO NOT ADD AT THIS SIZE` | `do-not-add` | `hold` |

Trim means selling part of the position. Sell means closing the whole position. A saved mandate that offers only the earlier four verdicts still works. A `TRIM` verdict always means a partial sale, even when the final transaction proposal says `SELL`.

If the line appears more than once, the last one counts. Without the line, `rating` is read as before and `owner_verdict` is absent. The valuation veto still applies to `rating` afterwards.

The confidence judge is unchanged. Its number is still the probability that the rating is right over the next 7 trading days, which is a shorter horizon than the mandate rules for. The run page's verdict card shows the owner verdict as "For your position" under the rating, and states the percentage as that probability ("43% chance the stock beats SPY by more than 0.5 percentage points over 7 trading days"), not as a conviction level.

#### How the rating is read

Without an owner verdict, the rating comes from the Portfolio Manager's `FINAL TRANSACTION PROPOSAL` line. The Portfolio Manager sometimes quotes the Trader's line before writing its own, so the last such line counts. Only when there is none does the reader fall back to a `Recommendation:` style header and then to the words in the text.

Two runs on the same day can still disagree. The models run without a fixed seed, and the debate is free text.

#### Reading earnings below the headline

The fundamentals and news analysts have extra earnings tools, and their default prompts tell them to explain every headline number that moved by its driver (one-off or non-operating items, timing shifts, FX, operating cash flow vs capex, segment mix) before calling it bullish or bearish:

- `get_earnings_release` fetches the latest earnings press release from SEC EDGAR (8-K Item 2.02, exhibit 99.1) and returns it as text with the filing URLs: segment results, one-off gains, FX commentary, cash flow and guidance. US SEC filers only.
- `get_earnings_surprise` gives reported vs consensus EPS for the last four quarters, plus next-quarter consensus and estimate revisions, from Yahoo. Yahoo does not keep past revenue consensus, so revenue beat/miss is not available.
- `get_cashflow` now lists the last eight quarters as operating cash flow − capex = free cash flow from SEC filings, plus trailing-twelve-month totals against the prior year. Other FCF figures (Yahoo's levered FCF, the company's own FCF definition) are listed separately and labelled, because they are not interchangeable.

- `get_estimate_revisions` (fundamentals and news) shows EPS and revenue consensus for upcoming quarters and years, the EPS estimate 90 days ago, and up/down revisions over 30 days. It also lists the consensus going into each of the last four prints, including revenue consensus, which fills the gap in `get_earnings_surprise`. From Alpha Vantage.
- `get_earnings_call_transcript` (fundamentals only, because a call is about 10k tokens) returns management's prepared remarks and the analyst Q&A, with a sentiment score per speaker. It defaults to the company's latest fiscal quarter (Alpha Vantage keys calls by fiscal quarter, so Apple's July–September call is 2026Q4 and Microsoft's is 2027Q1; the fiscal year end comes from Yahoo) and falls back one quarter when the newest call is not published yet (Alpha Vantage usually posts it a few days after the call). From Alpha Vantage.

The chat assistant has the same tools (`earnings_release`, `earnings_surprise`, `estimate_revisions`, `earnings_call_transcript`) and the same rule.

**Alpha Vantage budget.** The two Alpha Vantage tools need `ALPHA_VANTAGE_API_KEY` in `.env` (free key from https://www.alphavantage.co/support/#api-key). The free tier allows 25 requests a day and 1 a second. The web app counts every request in a per-day counter in Redis (UTC day), spaces requests 1.5 s apart, and stops at 25. If Alpha Vantage still answers with its per-second notice, the app waits 3 s and retries once. If it answers with its daily-limit notice first, the app marks the day as used up. Answers are cached (estimates 12 hours, a published transcript 30 days, a not-yet-published transcript 6 hours), so asking again costs nothing. A fresh company costs up to 3 requests: estimates, plus one or two transcript lookups. When the budget is used up, the tools say so and the analysts continue without them. The **usage** page shows the requests left today, and `usage_summary` in chat reports the same number.

**DCF out-of-regime guard.** The DCF is discarded when its base free cash flow is negative or under 1% of revenue, when the price is 3× the fair value or more (a margin of safety of −200% or worse), or when the fair value is more than 5× the price. A discarded DCF states no fair value and does not cap the rating (no "valuation veto"); the valuation card, the chat and the agents are given the reason. Before this, a capex-heavy company with negative FCF could get a nonsense fair value (e.g. $3.56 against a $254 price) that still blocked a BUY. The 3× bound replaced a looser 5× one that left Apple ($106 against $345) and Microsoft ($116 against $522) with a fair value, a warning that the fair value was out of regime, and a veto all at once.

**Valuation veto.** The veto caps a BUY or STRONG-BUY from the agent debate at HOLD. It needs two things to agree. First, the DCF signals overvaluation: the price is 1.5× the fair value or more (margin of safety −50% or worse), or the growth the price implies is more than 2.5× the company's historical FCF growth. Second, every multiple that can be compared, P/E and P/S, is at 1.5× or more of the stock's own history. One of them alone is not enough: a one-off charge inflates P/E by itself, and a lasting rise in margins inflates P/S by itself. The DCF signal alone no longer caps the rating, because the DCF grows FCF at a dampened historical rate capped at 15% a year and so marks most durable growers as overvalued: Apple, Microsoft, Nvidia and Visa were all vetoed at once. When the DCF signals overvaluation and the multiples do not back it, the result keeps its fair value, carries no veto, and adds a warning that names both multiples. When there is no historical P/E or P/S to compare, the result carries no veto and the warning says the valuation check is unverified, not passed; `veto.corroboration` holds the state (`corroborated`, `not_corroborated` or `unavailable`). The "own history" multiples use the average close over the twelve months each fiscal year covers, from about six years of daily prices. A year with fewer than 200 closes is left out. A separate cap applies when there is no DCF because free cash flow is not positive or inputs are missing: a P/S above 30 caps the rating at HOLD. A DCF that was discarded as out of regime does not trigger it. The thresholds are constants at the top of `apps/api/app/services/valuation/compose.py`.

**DCF base and banks.** The DCF now starts from trailing operating cash flow − capex (SEC filings, or Yahoo's statements outside the US) when that figure is positive, the same measure its growth history uses. Yahoo's levered FCF is only the fallback: for Microsoft it was $2.99B against $59.96B of OCF − capex, so the DCF was being discarded as a rounding error, and its P/FCF read 1294 instead of 65. P/FCF now uses the same base. The "own history" P/E beside each current multiple skips loss years: Intel's two priced years were both losses, which had produced a negative historical P/E, and it now shows none. With the real base, Microsoft's DCF is no longer discarded as a rounding error (it is now discarded by the out-of-regime guard above, because the price is 4.5× its fair value). Banks, insurers, capital-markets firms and mortgage lenders (by Yahoo industry) get no DCF at all, because their operating cash flow carries deposits, loans or policy float; the result says so and points at P/B against return on equity, and P/E. HSBC had been shown a $58 fair value against a $17.30 price. Card networks such as Visa keep their DCF.

**Share count and P/B.** The share count is market cap divided by price, so it covers every share class. Yahoo's own count covers only the listed class, which left Alphabet with 5.6B of its 12.3B shares and overstated its fair value per share. Yahoo's P/B is checked against market cap over total equity and replaced when the two differ by more than 1.5×: TSMC read 66.9 instead of about 8.5. When the price and the accounts are in different currencies and the check can't be made, no P/B is shown. The valuation given to the agents names the price it used and that price's date.

**Annual balance sheet and FCF.** Yahoo's summary statements have carried only revenue and net income since late 2024, so the annual history now takes total debt, cash, total assets, equity and free cash flow (operating cash flow − capex) from Yahoo's annual fundamentals time series. `get_balance_sheet` shows real figures and debt/equity again, the DCF subtracts real net debt (debt − cash, where cash includes short-term investments), and DCF growth comes from the company's FCF history instead of the 3% default. Before this, every company was valued as debt-free and growing at 3%.

**Beta.** The DCF discount rate is 4% + beta × 5% (CAPM), kept within 7–15%. When Yahoo returns no beta (Amazon does at times), it is computed the way Yahoo computes it: five years of monthly returns against the S&P 500 (US) or the Hang Seng (HK). That reproduces Yahoo's published figures (Apple 1.073 vs 1.069, Microsoft 1.102 vs 1.099). Other markets keep the beta-1 default when Yahoo has none.

**Quarterly operating income.** Yahoo's quarterly statements no longer carry operating income, so it now comes from the company's SEC filings (XBRL `OperatingIncomeLoss`, Q4 = full year − nine months), falling back to Yahoo's quarterly series for non-US filers (that series lags by a quarter or two). `get_income_statement` shows it next to net income, and names any quarter where net income is more than 25% above operating income: that gap is non-operating (investment gains, interest, tax), such as Amazon's Q2 2026, with $62.6B net income on $27.5B operating income. The risk report's quarterly margin column uses the same figure.

**Quarterly balance sheet.** `get_balance_sheet` now shows the last eight quarters from Yahoo's quarterly balance-sheet series as well as the annual table: total assets, total debt with its change from the previous row, cash, net debt (debt − cash), equity and debt/equity. A borrowing jump inside a fiscal year (Amazon's total debt went from $153B to $210B in Q1 2026) is now visible to the Fundamentals Analyst instead of waiting for the next annual row. Yahoo carries fewer rows for some markets (Tencent shows only its interim balance sheets, a year apart), so the change column is labelled against the previous row rather than as quarter-on-quarter.

**Quarterly history depth.** Yahoo's quarterly statements return only the last four quarters, so the risk report's year-on-year columns were always empty. Older quarters (revenue, net income, operating income) now come from Yahoo's quarterly series, and each quarter is compared with the quarter that ended about a year earlier, matched by date. Those older quarters have no EPS, so the EPS year-on-year column stays empty until four quarters of EPS exist. The debate's `get_income_statement` quarterly table gains the same YoY column next to QoQ, so a seasonal drop (Q1 after the holiday quarter) isn't read as a slump.

SEC asks callers to identify themselves: set `SEC_USER_AGENT` in `.env` (default `ai-trader contact@jjteoh.com`). Requests are throttled under SEC's 10 per second limit and cached.

## Tests

```sh
# api: pytest with fake OpenD client (no live OpenD needed)
cd apps/api && uv run pytest

# web: vitest unit + typecheck
cd apps/web && pnpm exec vitest run && pnpm exec nuxi typecheck

# web: the brief tables against a real, throwaway Postgres (skipped without the variable)
cd apps/web && BRIEFS_PG_URL=postgres://<user>:<password>@127.0.0.1:<port>/<db> pnpm exec vitest run tests/unit/briefs-store.pg.test.ts

# web: playwright e2e (requires the docker stack running + an agent set up in Settings)
cd apps/web && pnpm exec playwright test
```

The e2e test passes if either a chart canvas OR an inline error message appears — so it works with or without a working model key.

### Chat evals (real model)

`apps/web/tests/eval/` measures the chat prompts against the models chosen in Settings. The tools are stubbed with fixed data, so nothing is read from the broker, no order is placed and no debate is run. The evals are skipped unless `EVAL_LLM=1` is set, and they spend API credit: one pass of the three `chat-*` suites at the default 3 runs measured about 140 model requests.

```sh
cd apps/web && EVAL_LLM=1 DATABASE_URL=postgresql://<user>:<password>@localhost:5435/<db> ENCRYPTION_KEY=<key> pnpm exec vitest run tests/eval
```

`DATABASE_URL` must reach the compose Postgres from the host (port 5435), because the model choice and provider keys are read from it. `ENCRYPTION_KEY` is the one in `.env`.

| File | What it measures |
|---|---|
| `portfolio-answers.eval.test.ts` | Portfolio answers use the right figures and currency basis. |
| `chat-settled-risks.eval.test.ts` | With memories saying the USD exposure and tech tilt are settled, replies do not warn about them again and still carry the figures. Reports reply length per scenario. |
| `chat-buy-debate.eval.test.ts` | A debate (or a reused fresh run) backs a buy recommendation, no debate runs for a fact, a sell-side question or an order you already decided on, and a disagreeing verdict leads the reply. A reply that cites a verdict says when the valuation capped it and why, gives the bull and the bear case, names the 7-day horizon of the percentage and links the run. |
| `chat-memory-extract.eval.test.ts` | The memory extractor saves standing preferences and nothing else. |

Each scenario runs several times. A gated check must hold in at least two thirds of the runs; observations are reported and never fail the test. One small-tasks request per judged reply grades what a regular expression cannot (is this sentence a warning, does the reply open with the answer).

| Variable | Effect |
|---|---|
| `EVAL_RUNS` | Runs per scenario. Default 3. |
| `EVAL_REPORT_DIR` | Writes one JSON file per suite with every reply, tool call, check result and the request count. |
| `EVAL_CHAT_SYSTEM_FILE` | Uses the text in this file as the chat system prompt, to compare a prompt version against the current default. |
| `EVAL_REPLAY_DIR` | Re-scores the replies saved in a report directory instead of calling the model, after a check changes. |

Add `-t "<scenario name>"` to run one scenario.

`scripts/repro/` holds runtime checks for the streaming behaviour above (dropped chat connections, long silent debate steps, api restarts mid-run, resume). They run against the compose stack; see `scripts/repro/README.md`. The debate checks restart the api with `AGENTS_STUB_RUN_SECONDS` set, which swaps the TradingAgents graph for a stub that sleeps that long and decides `hold` without calling a model. Never set it in `.env`.

## What's next (later plans)

- Push subscriptions: live ticker / orderbook streaming
- Options chain viewer + screener UI
- Financial planning hub: goals, target allocation, rebalancing, liabilities, cashflow, and net-worth history
- Trade-safety evals + tool-call trace normalization (framework-free, against existing Postgres)
- Live broker trading polish: stronger approval UX, max-notional policies, audit ledger, and account allowlists
