# ai-trader

**A self-hosted AI copilot for your brokerage account.** Ask about your portfolio in plain words, get a multi-agent research debate before any buy, read a brief on your holdings each morning, and approve every order yourself.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Nuxt 4](https://img.shields.io/badge/Nuxt-4-00DC82?logo=nuxt.js&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-Python-009688?logo=fastapi&logoColor=white)
![LangGraph](https://img.shields.io/badge/LangGraph-multi--agent-1C3C3C)
![Docker](https://img.shields.io/badge/self--hosted-Docker%20Compose-2496ED?logo=docker&logoColor=white)

ai-trader connects a chat assistant to your real [moomoo](https://www.moomoo.com/) account through OpenD, and optionally to [Ghostfolio](https://github.com/ghostfolio/ghostfolio) for net worth across all your accounts. It runs on your own machine with your own model keys, or on the Claude or ChatGPT plan you already pay for. Your portfolio, keys and order history stay in your own database. Only the model calls and data lookups leave your server.

---

## What it does

**Chat with your brokerage account.** "How did my portfolio do today?" "Show NVDA daily." "Add AAPL to my watchlist." "Notify me when TSM drops below 180." The assistant has about 50 tools covering live quotes, charts, order books, positions, orders, fills, news, earnings, valuation and alerts. Charts and cards render inline in the reply.

**A research debate before every buy.** Ask "should I buy NVDA?" and the assistant first gets a verdict from a [TradingAgents](https://github.com/TauricResearch/TradingAgents) run on LangGraph. Four analysts (market, fundamentals, news, social) work in parallel. A bull and a bear argue, a trader proposes, three risk analysts challenge the proposal, and a portfolio manager decides. A confidence judge then scores how likely the call is to hold over the next 7 trading days. You can watch the whole debate stream live, and a recent run is reused instead of being paid for twice.

**Grounded research, not vibes.** It reads SEC 8-K earnings releases, results against consensus, earnings-call transcripts and estimate revisions. It computes a DCF valuation, or falls back to multiples and says why, and can cap a rating the numbers don't support. It runs technical analysis on 50+ indicators and scans your watchlist for value.

**Morning briefs.** Each morning, and around each market session, an analyst writes what changed for your holdings, what it means and which calls need a decision, with at most one new idea a morning. Every call is backed by a debate, and a scorecard later grades each one against its market's index (SPY for US stocks), with no model involved.

**You approve every order.** Briefs, debates, chat and algo strategies propose orders into an approval queue. Nothing is placed until you approve it on `/orders`. It suits overnight markets: proposals pile up during the day, you approve them in the evening, and moomoo holds them until the open.

**Portfolio planning.** Set target allocations, goals, debts and monthly cashflow. Ask "what should I buy this month?" to get a plan in whole board lots, with currency conversion, that never buys past a target. The plan understands locked holdings such as pensions and keeps broker holdings and net worth apart, so they are never counted twice.

**Paper algo trading.** Write strategies in Python with an AI assistant, backtest them, and run them on a schedule against a paper account. They run in a validated sandbox, and a kill switch stops them.

**Bring your own model.** Anthropic, OpenAI, Google, DeepSeek or OpenRouter API keys, or **Claude Code and Codex on your existing subscription**. Assign a different agent to each job (chat, briefs, debates, small tasks) with automatic fallback. `/usage` tracks every call's cost.

## Safety by design

Trading software with an LLM in the loop has to fail safe. ai-trader's defaults:

- **Paper by default.** Live orders need `ALLOW_LIVE_TRADING=true` on the server *and* a typed confirmation phrase that must match the order exactly. A phrase can be used only once, so a retry can't buy twice.
- **Daily live-notional cap** (`MAX_DAILY_LIVE_NOTIONAL_USD`), checked and applied atomically per account.
- **Algo strategies never trade live.** They run in an AST-validated sandbox with process time limits.
- **Idempotent approvals.** A double click, a second tab or a lost reply cannot place an order twice.
- **Daily cost cap** on research debates (`AGENTS_DAILY_COST_USD_CAP`).
- **Locked-down subscription runner.** Claude Code and Codex run with their shell, file and cloud features off. An egress proxy lets them reach only Anthropic and OpenAI.
- **Encrypted keys.** Provider keys are stored with AES-256-GCM.

## How it works

```mermaid
flowchart LR
    U([You]) --> WEB

    subgraph STACK["docker compose"]
        WEB["web<br/>Nuxt 4 · Vercel AI SDK<br/>chat · briefs · orders · portfolio"]
        API["api<br/>FastAPI · TradingAgents (LangGraph)<br/>broker bridge · algo engine"]
        RUN["runner<br/>Claude Code · Codex"]
        PG[("Postgres")]
        RD[("Redis cache")]
        WEB <--> API
        WEB <--> RUN
        WEB --- PG
        API --- PG
        WEB --- RD
    end

    API --> OPEND["moomoo OpenD<br/>quotes · positions · orders"]
    WEB --> LLM["LLM providers"]
    WEB --> DATA["Yahoo Finance · SEC EDGAR<br/>Tavily / Brave · Ghostfolio MCP"]
```

- **web** (Nuxt 4 + Nuxt UI) handles the UI and chat orchestration through the Vercel AI SDK. It owns the Postgres schema through Drizzle.
- **api** (FastAPI) wraps moomoo OpenD, embeds the TradingAgents LangGraph pipeline with Postgres checkpoints, and runs the algo scheduler.
- **runner** lets agents run on Claude Code or Codex subscriptions. Every tool call goes back through the app's own checks.
- Chat replies and research runs generate on the server, so closing the tab or losing the network doesn't cut them short.

## Quick start

**You need** Docker, [moomoo OpenD](https://www.moomoo.com/download/OpenAPI) running and logged in on the host (`127.0.0.1:11111`), and either a model API key or a Claude/ChatGPT plan.

```sh
git clone https://github.com/Ripwords/ai-trader.git
cd ai-trader
cp .env.example .env    # set APP_PASSWORD and the secrets (see the manual)
docker compose up -d --build
open http://localhost:3000
```

Sign in, open **Settings → models**, then add an API key or sign in to Claude Code or Codex. Add an agent and type `show me NVDA daily`.

[First-run details and every `.env` setting →](docs/manual.md#first-run)

## Documentation

The [operator manual](docs/manual.md) covers everything in depth:

| Topic | |
|---|---|
| Models, agents and jobs | [Models and agents](docs/manual.md#models-and-agents) |
| Morning and session briefs | [Briefs](docs/manual.md#briefs) |
| Orders and the approval queue | [Orders](docs/manual.md#orders) |
| Portfolio, plan and rebalancing | [Portfolio page](docs/manual.md#portfolio-page) |
| Every chat tool | [Chat tool catalogue](docs/manual.md#chat-tool-catalogue) |
| The multi-agent debate | [Research pipeline](docs/manual.md#research-pipeline) |
| Alerts, reminders, email and push | [Notifications & reminders](docs/manual.md#notifications--reminders) |
| Trading guardrails | [Safety rails](docs/manual.md#safety-rails) |
| Tests and chat evals | [Tests](docs/manual.md#tests) |

The UI design system is in [`design.md`](design.md).

## Tech stack

| Layer | |
|---|---|
| Frontend | Nuxt 4, Vue 3, Nuxt UI v4, Tailwind CSS |
| AI orchestration | Vercel AI SDK, Model Context Protocol, LangGraph, TradingAgents |
| Backend | Nitro, FastAPI, Python |
| Data | Postgres 16 with Drizzle ORM, Redis |
| Broker and market data | moomoo OpenD, Yahoo Finance, SEC EDGAR, Alpha Vantage |
| Tests | Vitest, Playwright, pytest, LLM evals against real models |

## Development

```sh
cd apps/api && uv run pytest                                  # api, against a fake OpenD
cd apps/web && pnpm exec vitest run && pnpm exec nuxi typecheck  # web unit tests + types
cd apps/web && pnpm exec playwright test                      # e2e, against the running stack
```

```
apps/
  web/      Nuxt app: pages, chat tools, prompts, Drizzle schema
  api/      FastAPI: moomoo bridge, TradingAgents, algo engine
  runner/   Claude Code / Codex runner
  egress/   allow-list proxy for the runner
```

## Roadmap

- Live ticker and order book streaming
- Options chain viewer and screener UI
- Trade-safety evals and tool-call trace normalisation
- Stronger approval UX, an audit ledger and account allow-lists for live trading

## Disclaimer

ai-trader is a personal research and portfolio tool, **not financial advice**. LLMs make mistakes, and market data can be delayed or wrong. You are responsible for every order you approve. Start on a paper account.

## License

[MIT](LICENSE)
