# Agents and subscription engines: design

Date: 2026-12-12
Status: draft, awaiting owner approval

Items marked **(call)** are the designer's decisions, not the owner's. Challenge those first.

## Intent

The owner already pays for Claude Code and Codex, and does not want to pay for API tokens on top to
use this app. Any job that uses a model should be able to run on a subscription or on an API key, and
the owner chooses which.

The unit of choice is a named **agent**. Different jobs can use different agents.

The owner's definition of done: the agents, all the AI tools, and research work.

## Goals

1. Two new engines, **Claude Code** and **Codex**, alongside the five API provider kinds.
2. Named agents, with a default agent per job and a picker in chat.
3. Every job that uses a model can run on every engine: chat, strategy writing, risk report, the
   research debate, and small tasks (chat titles, memory extraction, news angles).
4. Every chat tool works on every engine: the 53 tools in `makeTools`, the 11 allowlisted Ghostfolio
   tools, the 9 slash commands, and `propose_config` in the strategy editor.

## Non-goals

- Other people signing in to this instance. The app stays private and single-owner. Someone else
  would self-host their own copy with their own logins, so no personal paths or accounts in code, but
  no onboarding for them either.
- A shell, file editing or code execution for agents. A separate analyst agent could come later.
- Running Claude Code or Codex on an API key. API keys keep using the existing provider path.
- Resuming an engine's own session between turns **(call)**. See "Conversation history".

## Anti-goals

- API money spent without the owner having opted in.
- A real-money order that skips the typed confirmation.
- A tool that works on one engine and silently fails on another.

## Constraints

- **Vendor rules.** Anthropic does not permit routing requests through plan credentials on behalf of
  other users. OpenAI says app-server login "has never been permitted for commercial or hosted
  services". Neither explicitly rules on a personal self-hosted app. Only the official Claude Agent
  SDK and Codex binaries may use the logins. Never extract a token to call a model endpoint directly.
- **zod.** Web is pinned to zod 3.25.76. The Claude Agent SDK declares a zod 4 peer dependency. The
  runner is its own package, so web's pin does not change.
- **Where it runs.** Production is the Docker Compose stack on ripwords-dell, an always-on machine.
  Development and verification simulate it with the same compose stack on the owner's 16 GB laptop.
  Anthropic's hosting guide suggests starting at 1 GiB per agent, so give the runner a compose memory
  limit and keep the turn limit configurable.
- apps/web dependencies change through `npx pnpm@9` only.
- **Local mode only (owner requirement, 2026-12-12).** Engines run their agent loop on the owner's
  machine. Never use Codex cloud tasks, Claude remote or cloud sessions, claude.ai connectors, Remote
  Control, or session sync. Nothing persists to the owner's cloud accounts. Claude runs with
  `persistSession: false`, telemetry, error reporting and non-essential traffic off. Codex threads are
  `ephemeral`, with `history.persistence = "none"`, analytics, feedback and OTel off, and remote plugins
  and the daemon off. The only data that leaves is each model call to Anthropic or OpenAI.

## Approaches considered

| | Trade-off |
|---|---|
| **1. Separate agent runner container (chosen by the owner)** | One more container and an internal API. Engines are isolated from database and broker secrets, and chat and debate share one path. |
| 2. Engines inside the web container | Fewer parts. Engines run beside secrets, a web rebuild kills running debate turns, and zod conflicts. |
| 3. A proxy that presents a subscription as an API | Least code. Uses plan logins outside the official tools, which risks the account. Ruled out. |

## What was verified

Tested offline on 2026-12-12 with Codex CLI 0.177.3 and Claude Code 2.1.346, using a fake local
model, empty configs and no logins:

- **Claude Code** with `--tools ""`, strict MCP config, no setting sources and `dontAsk` offers only
  our MCP tool, plus an inert deferred-tool placeholder. `--tools WebSearch` adds only web search.
- **Codex** with its shell and other features off still offers `apply_patch`. A write attempt was
  rejected with `sandbox: read-only` and `approvalPolicy: never`, and also rejected with
  `environments: []`. The same write succeeded in a `workspace-write` control run.
- **Codex** called our HTTP MCP tool and returned its result under those same restrictions.
- Both streamed text as deltas.

**Not yet verified:** real logins, plan-limit errors, native web search results, long tool calls, and
end-to-end streaming into the chat page. Stage 1 must prove these.

## Design

### Agents

An agent has:

| Field | Notes |
|---|---|
| Name | Unique |
| Engine | An existing API provider, Claude Code, or Codex |
| Model | Free text with suggestions, as today |
| Reasoning effort | Only shown where the engine supports it |
| Extra instructions | Appended to the job's prompt; never replaces it |
| Tool access | **None**, **Everything except trading**, or **Full** |
| Web search | The engine's own search. Claude Code and Codex only |
| Backup agent | Optional, empty by default |

- "Everything except trading" removes `trade_place_order`, `trade_propose_order`,
  `trade_modify_order`, `trade_cancel_order`, `algo_kill` and `algo_unkill` **(call)**. Research,
  alerts, reminders, watchlist and planning stay. Each tool's access level is declared in
  `TOOL_CATALOG`, so a new tool cannot compile without one.
- Web search defaults to off. Turning it on for an agent with Full access shows a warning, because web
  pages can carry hidden instructions. The app's own `search_web` is unaffected.
- Deleting an agent is blocked while a job or another agent's backup uses it, as providers are today.
- Tool access filters the chat and strategy tool sets. Jobs with a fixed tool set (the debate analysts,
  strategy writing's `propose_config`) keep their own list. Settings refuses an agent with **None**
  access for the debate fast roles, because the analysts need their tools **(call)**.

**Jobs:** chat, strategy writing, risk report, debate deep roles, debate fast roles, small tasks. Each
has exactly one default agent.

**Migration:** the current chat and quick selections become two agents with Full access, named after
their models. Chat, strategy writing, risk report and debate deep roles point at the first; the rest
at the second. Behaviour is unchanged until the owner switches something. It must be idempotent.

### Agent runner

A new TypeScript service, `apps/runner`, in its own container. It holds the two logins in a private
volume and has no database URL, broker access, provider API keys or `INTERNAL_BEARER`. It sits on a
network that reaches web and api but not Postgres, Redis or OpenD, and publishes no host port.

A separate network is not enough. The runner needs internet access, and through it could reach
Postgres's published port and OpenD on the host. All of its outbound traffic therefore goes through an
egress proxy that allows only the vendor domains the engines need. The allowlist is pinned in the repo,
and the lockdown test checks that the runner cannot open Postgres, OpenD or an arbitrary site
**(call)**.

It does three things:

1. **Run a turn.** Input: engine, model, effort, system prompt, messages, web search flag, optional
   output JSON schema, and an optional tool endpoint with its token. Output: a stream of normalized
   events: text, reasoning, tool started, web search activity, usage, and one final outcome. Outcomes
   are typed: finished, stopped, plan limit reached (with reset time when reported), signed out, or
   failed.
2. **Cancel a turn**, also when the caller disconnects.
3. **Report and manage sign-in** for each engine.

Web and api authenticate with a dedicated secret. Claude Code runs through the Agent SDK. Codex runs
through `codex app-server` over stdio. Both use exactly the locked-down settings verified above, as a
non-root user, in an empty working directory. `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` must never be in
the engine environment: Claude Code prefers an API key over the plan login, which would silently bill.

**Parallelism (call):** debate turns share a limit, default 4, so all four analysts can run at once.
Chat turns and small tasks are exempt. A turn can wait on another job: chat waits on a debate, and a
news analyst's `get_news` reaches web's contextual news, which runs the small-tasks job
(`contextual-news-angles.ts`). Counting those against the same limit could deadlock.

### Tools

Tools keep running where they run today. The runner never executes one.

For each turn, the caller opens a **tool session**: the exact tool set for that turn, behind a random
token that expires when the turn ends. The engine reaches it as an MCP server.

- **Web** serves chat and strategy tools, from the same `makeTools` result the API path uses, including
  Ghostfolio. The session keeps the request's cookie and the owner's latest message, so self-fetching
  tools and the `LIVE PLACE / MODIFY / CANCEL` checks behave the same. Confirmation stays enforced in
  our code.
- **Api** serves the debate's research tools, limited to the calling analyst's own list.

**Web, not the runner, writes tool cards into the chat stream**, since it runs the tool and has the
full input, output and progress frames. Cards, saved history and the live `agents_debate` timeline
therefore keep their current shapes. Requirements:

- Text that came before a tool call must appear before its card. Text and tool calls arrive on
  separate connections, so the runner's "tool started" event is the ordering marker.
- The engine's tool timeout must exceed the longest debate. Both engines default lower.
- The model receives the last yield of a streaming tool, as today.
- `maxSteps` must hold on both engines. Where an engine has no turn limit, the tool session refuses
  further calls and tells the model to answer with what it has.
- Tools are listed directly, not behind the engine's tool search, where the engine allows it. Codex
  deferred ours in testing, so stage 1 must check that it reliably finds the right tool among 64.

Slash commands cannot force a tool on these engines. They use the directive-only path DeepSeek already
uses.

### Conversation history

The app keeps owning history. Every turn starts a fresh engine session seeded with the same messages
the API path sends today: the request body's messages after `trimHistory` (`chat.post.ts`), so retry and
edit behave as they do now **(call)**. Switching agents mid-chat, retrying,
editing and container restarts then all behave the same. The cost is more plan tokens on long chats.
Session resume can be added later if that proves to matter.

### Jobs without tools

Risk report, titles, memory extraction and news angles use `generateText` or `generateObject`. A
`LanguageModel` implementation backed by the runner lets that code stay as it is, including structured
output. It refuses tool calls; those jobs use the turn API.

### Research debate

- **Non-tool roles** (both researchers, the managers, trader, three risk analysts, confidence judge)
  use a LangChain chat model backed by the runner. `ContextLlm` and the prompts do not change.
- **The four analysts** each become one agent turn on subscription engines: same prompt, same tool
  list, with the engine running the tool loop. The graph shape, the parallel fan-out and the debate
  order do not change.
- Tool calls and results must still appear live on the run page in the current event format, and
  finished analysts must still checkpoint.
- Deep and fast roles may use different engines.
- The `reasoning_effort` and `deep_thinking` run options override the agent's effort, as today.
- Agents on API keys keep the current LangChain path untouched.

### Plan limits and fallback

- **No backup set:** the job stops and says which engine hit its limit and when it resets, if known.
- **Backup set:** it is used when the engine is at its limit, signed out or unreachable, and only if
  the turn has produced no text and called no tool **(call)**. Later than that, the turn stops and
  offers a retry on the backup. This prevents an order or alert from being repeated.
- Replies from a backup say so. A backup on an API key shows a cost warning when it is selected.
- One backup per agent, not a chain **(call)**.
- **Debates never switch agents mid-run.** The run stops as resumable, using the existing checkpoint
  and resume. A backup is used only if the primary is unavailable before the run starts.
- The run records which agents it used. A resume uses those same agents, not the current job settings.
  If one is still unavailable, the resume button offers its backup, labelled, and the run page notes
  which stages ran on it **(call)**.

### Sign-in

In Settings, each engine shows signed in, signed out or unreachable.

- **Claude Code:** the owner runs `claude setup-token` on any computer and pastes the result. It lasts
  about a year. Web passes it to the runner and does not store or log it.
- **Codex:** device-code sign-in. Settings shows the link and code. Codex refreshes its own login.
  Device-code sign-in may need enabling in ChatGPT's security settings.

Each engine has a Test button that runs one short turn.

### Usage

`llm_usage` records whether a call was billed to an API key or included in a plan. `/usage`, the
`usage_summary` tool and the run page show plan calls as tokens with "included in plan", never as $0 or
unpriced.

The debate needs its own change. Today it never writes `llm_usage`. `AGENTS_DAILY_COST_USD_CAP` sums
`agent_runs.cost_usd` (`cost_cap.py`), and each run prices every token at the deep model's rate
(`routers/agents.py`). The run must count tokens per role, price only the API-billed ones at their own
model's rate, and record plan tokens separately. Only the API-billed cost counts toward the cap.

### Interface

Settings → models becomes three sections: Engines (providers plus the two sign-ins), Agents, and Jobs.
The chat box gains an agent picker, hidden when only one agent exists. The choice is stored per thread.
Each reply shows its agent's name. The `model · …` header badge shows the agent. Follow the UI rules
in the owner's global instructions, including 14 px minimum text and app modals only.

## Build order

Each stage is usable and verified before the next.

1. **Prove it.** Runner with both engines, real sign-in, and one chat turn using a read-only tool.
   Resolves everything under "Not yet verified". If either engine fails here, stop and tell the owner.
2. **Agents and chat.** Agents, jobs, migration, Settings, picker, all chat tools, fallback, usage.
3. **Strategy writing and tool-free jobs.**
4. **Debate.**

## Acceptance

Goals are met when all of these pass on Claude Code, on Codex, and on one API provider:

- **Tool parity (automated):** each of the 64 tools is listed with the same name, description and
  input schema as on the API path, and a call returns the same output and card part. Uses a fake model
  and stubbed services, so it runs in CI without a login.
- **Lockdown (automated):** against the installed engine versions, a scripted file write and a shell
  call both fail, and the offered tool list matches a pinned list. Engine versions are pinned, so an
  upgrade that adds a tool fails this test.
- **Trading safety (automated):** a real-money order is refused without the exact phrase, a phrase works
  once, and an agent without trading access cannot list or call trading tools.
- **Research (real models):** all 9 slash commands call their tool and give a complete answer. A full
  debate finishes with a rating, confidence, live timeline and all four reports. A debate stopped
  partway resumes without rerunning finished analysts.
- **Tool choice (real models):** the existing evals in `apps/web/tests/eval` pass their current gates.
- **Chat behaviour:** Stop, refresh mid-reply, switching agent mid-thread and fallback all work.

No test places a real-money order. Real-model checks use paper trading only.

The README's Model providers, Cost and architecture sections are updated in the same change as each
stage.

## Left to the builder

- Event and endpoint shapes between web, api and runner.
- How the Python side serves MCP.
- Table layout for agents and jobs.
- How the transcript is formatted for each engine, as long as earlier turns cannot be mistaken for
  the owner's current message.

## Addendum (2026-12-12, during planning): how tools reach the engines

The plan replaces per-turn tool sessions hosted by web and api with a relay inside the runner. The
runner serves each turn's tool list to the engine as a local MCP server. When the engine calls a tool,
the runner pauses the turn and returns the call to the caller. The caller runs the tool where it runs
today and resumes the turn with the result. On the caller side, a runner turn is wrapped as an
ordinary model: an AI SDK `LanguageModelV3` in web, and a LangChain chat model in api.

What this changes:

- The runner still never executes a tool.
- The runner never calls web or api, so it needs no route to them.
- Tool cards, ordering, Stop, `maxSteps`, the debate's live events and checkpoints keep working through
  the existing code paths, unchanged.
