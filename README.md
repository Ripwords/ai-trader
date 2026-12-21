<p align="center">
  <img src="docs/assets/hero.png" alt="ai·trader — an AI copilot for your brokerage account" width="100%">
</p>

<p align="center">
  Research, briefs and orders for your moomoo account. <b>You approve every trade.</b>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-d4a96a?style=flat-square" alt="MIT"></a>
  <img src="https://img.shields.io/badge/Nuxt_4-0b0c0e?style=flat-square&logo=nuxt.js&logoColor=white" alt="Nuxt 4">
  <img src="https://img.shields.io/badge/FastAPI-0b0c0e?style=flat-square&logo=fastapi&logoColor=white" alt="FastAPI">
  <img src="https://img.shields.io/badge/LangGraph-0b0c0e?style=flat-square" alt="LangGraph">
  <img src="https://img.shields.io/badge/Docker-0b0c0e?style=flat-square&logo=docker&logoColor=white" alt="Docker">
</p>

<table>
  <tr>
    <td width="33%" valign="top">
      <img src="docs/assets/chat.png" alt="">
      <h3>Ask your portfolio</h3>
      Quotes, charts, positions, news, earnings and alerts. About 50 tools, all in plain words.
    </td>
    <td width="33%" valign="top">
      <img src="docs/assets/debate.png" alt="">
      <h3>Debate before buying</h3>
      Analysts, bull vs bear and a risk panel argue it out. A portfolio manager makes the call.
    </td>
    <td width="33%" valign="top">
      <img src="docs/assets/approve.png" alt="">
      <h3>Approve every order</h3>
      Briefs, chat and strategies only propose. Nothing trades until you say so.
    </td>
  </tr>
</table>

## Features

- **Chat**: "show NVDA daily", "how did I do today?", "alert me if TSM drops below 180".
- **Research**: SEC earnings, consensus beats, call transcripts, DCF valuation, technicals.
- **Multi-agent debate**: [TradingAgents](https://github.com/TauricResearch/TradingAgents) on LangGraph, streamed live, with a 7-day confidence score.
- **Morning briefs**: what changed for your holdings and what needs a decision. Every call is graded against the index.
- **Planning**: target allocation, goals and rebalancing in whole board lots.
- **Paper algos**: write, backtest and schedule Python strategies in a sandbox.
- **Any model**: Anthropic, OpenAI, Google, DeepSeek, OpenRouter, or your Claude Code / Codex plan.

## Safe by default

| Guardrail | |
|---|---|
| Paper first | Live orders need a server flag *and* a typed, one-time confirmation phrase |
| Capped | Daily live-notional and research-cost limits |
| Idempotent | Retries, double clicks and lost replies never place an order twice |
| Contained | Algos are sandboxed and paper-only. The model runner can reach only its API |

## Architecture

```mermaid
flowchart LR
    You([you]) --> web["web · Nuxt 4 + AI SDK"]
    web <--> api["api · FastAPI + LangGraph"]
    web <--> runner["runner · Claude Code / Codex"]
    api --> opend["moomoo OpenD"]
    web --> llm["LLM providers"]
    web --> data["Yahoo · SEC · Ghostfolio"]
    web & api --- db[("Postgres · Redis")]
```

## Quick start

Needs Docker, [moomoo OpenD](https://www.moomoo.com/download/OpenAPI) logged in on the host, and a model key or a Claude / ChatGPT plan.

```sh
git clone https://github.com/Ripwords/ai-trader.git && cd ai-trader
cp .env.example .env          # set APP_PASSWORD and secrets
docker compose up -d --build  # → http://localhost:3000
```

Then go to **Settings → models**, add an agent and ask `show me NVDA daily`.

## Docs

The [operator manual](docs/manual.md) covers [setup](docs/manual.md#first-run), [agents](docs/manual.md#models-and-agents), [briefs](docs/manual.md#briefs), [orders](docs/manual.md#orders), [portfolio](docs/manual.md#portfolio-page), [chat tools](docs/manual.md#chat-tool-catalogue), [the debate](docs/manual.md#research-pipeline), [alerts](docs/manual.md#notifications--reminders), [safety](docs/manual.md#safety-rails) and [tests](docs/manual.md#tests).

---

<sub>Not financial advice. LLMs make mistakes and data can be delayed. Start on a paper account. MIT licensed.</sub>
