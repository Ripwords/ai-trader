# Agents and Subscription Engines Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the owner run every model-using job in ai-trader on named agents backed by Claude Code, Codex or an API key.

**Architecture:** A new `apps/runner` service drives the official Claude Agent SDK and `codex app-server`. Tool calls are relayed, not executed: the runner pauses the turn and hands each call back to its caller. On the caller side, a runner turn is wrapped as an ordinary model: an AI SDK `LanguageModelV3` in web, and a LangChain `BaseChatModel` in api. Existing tool loops, cards, Stop, step limits, the debate graph and checkpoints therefore run unchanged.

**Tech Stack:** Node 22 + TypeScript (runner, h3 HTTP, `@modelcontextprotocol/sdk` server, `@anthropic-ai/claude-agent-sdk` 0.3.346 with zod 4, `@openai/codex` 0.177.3), Nuxt 4 + AI SDK 6 (web), FastAPI + LangChain (api), Drizzle/Postgres, Squid egress proxy, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-12-agents-and-subscription-engines-design.md`

## Global Constraints

- The owner asked for minimal written tests: real Playwright tests against the running stack, plus one runner lockdown test. No unit-test sweep.
- Real-model tests use paper trading only. No test places a real-money order.
- The runner container has no `DATABASE_URL`, broker access, provider API keys or `INTERNAL_BEARER`. It sits only on an `internal: true` network and reaches the internet only through the egress proxy.
- `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` never reach an engine process.
- Engines run as a non-root user in an empty working directory. Claude: `tools` limited to `[]` or `['WebSearch']`, `settingSources: []`, `strictMcpConfig`, `permissionMode: 'dontAsk'`. Codex: `approvalPolicy: 'never'`, `sandbox: 'read-only'`, `environments: []`, the features listed in Task 1 off, and `web_search` set to `disabled` or `live`.
- apps/web dependency changes use `npx pnpm@9`. Web stays on zod 3.25.76. The runner is a separate package on zod 4.
- After an apps/web or apps/api change, rebuild with `docker compose up -d --build <service>`.
- Commit identity is already `teohjjteoh@gmail.com`. Use Conventional Commits and stage explicit paths.
- UI: text at least 14 px, Nuxt UI controls at `size="md"`, app modals only, and no switcher when there is only one choice.
- The README is updated in the same task as the behaviour it describes.

## Review Focus

1. **Parallel tool calls in one engine step.** Claude can call two tools at once. Both must reach the caller in the same paused segment, or in consecutive segments, and neither may be lost. Pinned in Task 1's smoke script and Task 7's chat test (a question needing two tools).
2. **A paused turn that is never resumed.** This happens on the step limit, Stop, or a closed tab. The runner must cancel it so the engine process doesn't leak. Pinned in Task 1 (idle TTL, and cancel on disconnect) and Task 3 (`release()` on finish or abort).
3. **Plan limit or signed out on the first call.** The reply must show a clear message, or use the backup with a label, and never spend API money silently. Pinned in Task 7's fallback test, using a signed-out engine.
4. **Long tools.** `agents_debate` takes minutes. The engine's MCP tool timeout and the runner's idle TTL must both exceed 60 minutes. Pinned in Task 7's debate-from-chat test.
5. **History carrying earlier tool calls.** A second message in a thread whose first reply used tools must still answer correctly when the seed transcript renders those calls as text. Pinned in Task 7 (a two-message chat).

---

### Task 1: Runner service with relayed tool calls (Stage 1: prove it)

**Files:**
- Create: `apps/runner/package.json`, `tsconfig.json`, `src/server.ts`, `src/turns.ts`, `src/mcp-relay.ts`, `src/engines/claude.ts`, `src/engines/codex.ts`, `src/auth.ts`, `src/protocol.ts`
- Create: `apps/runner/scripts/smoke.mjs`, which runs against a runner started on the host with the host's logins

**Interfaces (produces), defined in `src/protocol.ts`:**

```ts
type Engine = 'claude-code' | 'codex'
interface TurnRequest {
  engine: Engine; model: string; effort?: string
  system: string            // replaces the engine's own instructions
  transcript: string        // rendered history plus the current message
  tools: Array<{ name: string; description: string; inputSchema: object }>
  webSearch: boolean
  outputSchema?: object     // JSON Schema draft-07
}
type TurnEvent =
  | { type: 'text-delta'; delta: string }
  | { type: 'reasoning-delta'; delta: string }
  | { type: 'tool-call'; callId: string; name: string; input: unknown }
  | { type: 'web-search'; query: string }
  | { type: 'paused'; turnId: string }   // tool calls in this segment await results
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'finish'; outcome: Outcome; output?: unknown }  // output = structured result
type Outcome =
  | { kind: 'finished' } | { kind: 'stopped' }
  | { kind: 'limit'; resetsAt?: string; message: string }
  | { kind: 'signed-out'; message: string } | { kind: 'failed'; message: string }
interface ToolResult { callId: string; output: string; isError?: boolean }
```

HTTP, all requiring `authorization: Bearer $RUNNER_SECRET`, with NDJSON responses:
- `POST /turns` (body: `TurnRequest`) streams one segment, ending in `paused` or `finish`.
- `POST /turns/:id/results` (body: `{ results: ToolResult[] }`) streams the next segment.
- `DELETE /turns/:id` cancels the turn. A client disconnecting mid-segment also cancels it.
- `GET /engines` returns `{ 'claude-code': EngineStatus, codex: EngineStatus }`, where `EngineStatus = { state: 'signed-in' | 'signed-out' | 'error'; detail?: string }`.
- `POST /engines/claude-code/token` (body: `{ token }`) stores the token in `$RUNNER_HOME/claude-token` with mode 0600.
- `DELETE /engines/:engine` signs out.
- `POST /engines/codex/login` returns `{ loginId, verificationUrl, userCode }`. `GET /engines/codex/login/:id` returns `{ state: 'pending' | 'done' | 'failed' }`.
- `GET /engines/:engine/models` returns `string[]`. For Codex, this comes from app-server `model/list`. For Claude, it is a fixed list plus whatever the SDK reports.

- [ ] **Step 1: Scaffold the package and implement `turns.ts`.** Turns live in a `Map`. Each tool call is a promise, resolved by `/results`. A segment ends 150 ms after the last `tool-call` while that call is still unresolved: emit `paused`, then close. A tool call that arrives while no segment is open is buffered and emitted first in the next segment. Idle TTL is 70 minutes, after which the turn is cancelled. Debate turns are limited to `RUNNER_MAX_BACKGROUND` (default 4) concurrent turns. A request header `x-turn-class: chat|small|debate` selects the class; only `debate` counts toward the limit.
- [ ] **Step 2: Implement `mcp-relay.ts`.** It is a streamable-HTTP MCP server on `127.0.0.1:<random port>`, at path `/mcp/<turnId>/<random secret>`. `tools/list` returns the turn's tools verbatim. `tools/call` calls `turn.awaitToolCall(name, args)` and returns `{ content: [{ type: 'text', text: output }], isError }`.
- [ ] **Step 3: Implement `engines/claude.ts`.** Call `query()` with the prompt as an async generator so `interrupt()` works, and these options:
  - `systemPrompt: system`, `model`, `effort` mapped to `maxThinkingTokens` only where Claude supports it, `includePartialMessages: true`
  - `tools: webSearch ? ['WebSearch'] : []`, `settingSources: []`, `strictMcpConfig: true`, `permissionMode: 'dontAsk'`
  - `allowedTools`: every relay tool as `mcp__app__<name>`, plus `WebSearch` when web search is on
  - `mcpServers: { app: { type: 'http', url, alwaysLoad: true } }`
  - `outputFormat` when an output schema is given
  - `env`: `PATH`, `HOME=$RUNNER_HOME/claude-home`, `CLAUDE_CONFIG_DIR` (same path), `CLAUDE_CODE_OAUTH_TOKEN` from the stored token, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `MCP_TOOL_TIMEOUT=3900000`, the proxy variables
  - `cwd`: an empty temporary directory

  Map `stream_event` `text_delta` and `thinking_delta` to deltas. Map the result to usage and a finish outcome: rate-limit or usage-limit errors become `limit`, with `resetsAt` when present, and authentication errors become `signed-out`.
- [ ] **Step 4: Implement `engines/codex.ts`.** Start one `codex app-server` per turn over stdio, with `CODEX_HOME=$RUNNER_HOME/codex-home` and these `-c` overrides:
  - `web_search` = `disabled` or `live`
  - `features.shell_tool`, `unified_exec`, `view_image`, `image_generation`, `multi_agent`, `goals`, `apps`, `plugins`, `tool_suggest`, `browser_use`, `computer_use` and `sleep_tool` all `false`
  - `mcp_servers.app.url` set to the relay URL, and `mcp_servers.app.tool_timeout_sec=3900`

  Call `initialize` with `experimentalApi: true`. Call `thread/start` with `{ model, approvalPolicy: 'never', sandbox: 'read-only', environments: [], baseInstructions: system, ephemeral: true, cwd: <empty dir> }`. Then call `turn/start` with `{ input: [{ type: 'text', text: transcript, text_elements: [] }], effort, outputSchema }`.

  Map these notifications:
  - `item/agentMessage/delta` → `text-delta`
  - `item/reasoning/summaryTextDelta` → `reasoning-delta`
  - `turn/completed` → `finish`
  - a web search item → `web-search`
  - `thread/tokenUsage/updated` → usage
  - the account rate-limit error → `limit`

  Cancel with `turn/interrupt`, then kill the process.
- [ ] **Step 5: Implement `auth.ts` and `server.ts`.** Codex login uses a long-lived app-server with `account/login/start` `{ type: 'chatgptDeviceCode' }`, and status comes from `account/read`. Claude status is `signed-in` when a token is stored and a 1-token `query` succeeds, and the result is cached for 5 minutes. The server refuses to start if `RUNNER_SECRET` is shorter than 32 characters.
- [ ] **Step 6: Run the real-login smoke test on the host.** Start `RUNNER_SECRET=<64 chars> RUNNER_HOME=<scratch dir> node dist/server.js` with the host's own Claude and Codex logins. `smoke.mjs` sends, for each engine, "What is NVDA's price? Then also give AAPL's." with a fake `get_quote` tool. It answers tool calls with `{"price":123}` and asserts:
  - at least two `tool-call` events
  - a final text containing `123`
  - `finish.outcome.kind === 'finished'` and non-zero usage
  - a second turn with an `outputSchema` returns `output` matching it

  Expected: both engines PASS. **If either fails for a reason that can't be fixed, stop and tell the owner.**
- [ ] **Step 7: Commit** `feat(runner): relay Claude Code and Codex turns with app tools`.

### Task 2: Runner container, egress proxy and lockdown test

**Files:**
- Create: `apps/runner/Dockerfile` (`node:22-bookworm-slim`, non-root `runner` user, `RUNNER_HOME=/data`), `apps/egress/Dockerfile` (alpine + squid), `apps/egress/squid.conf`
- Modify: `docker-compose.yml`, `.env.example`
- Create: `apps/runner/test/lockdown.test.ts` (vitest, using the fake model from the probe)

- [ ] **Step 1: Write `squid.conf`.** Allow `CONNECT :443` only to `.anthropic.com`, `.claude.ai`, `.claude.com`, `.openai.com` and `.chatgpt.com`. Deny everything else.
- [ ] **Step 2: Update Compose.**
  - Add network `agents: { internal: true }`.
  - The `egress` service joins `agents` and `default`.
  - The `runner` service joins `agents` only, with `HTTPS_PROXY=http://egress:3128`, `NO_PROXY=localhost,127.0.0.1`, `RUNNER_SECRET`, volume `runner-data:/data` and `mem_limit: 6g`.
  - `web` and `api` also join `agents` and get `RUNNER_URL=http://runner:8080` and `RUNNER_SECRET`.
- [ ] **Step 3: Write the lockdown test**, using the fake model from the probe:
  - Claude's offered tools equal `['DeferredToolPlaceholder', 'mcp__app__get_quote']`.
  - Codex's offered tools equal the pinned list `['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'apply_patch', 'tool_search']`.
  - A scripted `apply_patch` write leaves no file behind.
- [ ] **Step 4: Run it.** `cd apps/runner && npx vitest run`. Expected: PASS.
- [ ] **Step 5: Bring the stack up and check isolation.** Run `docker compose up -d --build runner egress`, then, inside the runner container:
  - `curl -sS https://api.anthropic.com` reaches the server (any HTTP status).
  - `curl https://example.com` gets 403 from the proxy.
  - Connecting to `host.docker.internal:5435` and to `postgres:5432` both fail.
- [ ] **Step 6: Commit** `feat(runner): container with egress allowlist and lockdown test`.

### Task 3: Web agents model and runner-backed model

**Files:**
- Modify: `apps/web/db/schema.ts`, plus a new Drizzle migration. Add table `agents`, column `chat_threads.agent_id` (nullable), and `llm_usage.billing` (`'api' | 'plan'`, default `'api'`).
- Create: `apps/web/types/agents.ts`, `apps/web/server/lib/agents.ts`, `apps/web/server/llm/runner-client.ts`, `apps/web/server/llm/runner-model.ts`, `apps/web/server/llm/backup-model.ts`
- Modify: `apps/web/server/llm/model.ts`, `server/llm/tool-catalog.ts` (add `access: 'read' | 'trade'` to each entry), `server/lib/llm-cost.ts`

**Interfaces (produces):**

```ts
// types/agents.ts
type AgentEngine = { kind: 'api'; providerId: string } | { kind: 'claude-code' } | { kind: 'codex' }
type ToolAccess = 'none' | 'read' | 'full'
interface Agent { id: string; name: string; engine: AgentEngine; modelId: string; effort: string | null;
  instructions: string; toolAccess: ToolAccess; webSearch: boolean; backupAgentId: string | null }
type Job = 'chat' | 'strategy' | 'risk' | 'debate_deep' | 'debate_fast' | 'small'
type JobAssignments = Record<Job, string /* agent id */>
// server/lib/agents.ts
listAgents(): Promise<Agent[]>; getJobAssignments(): Promise<JobAssignments | null>
ensureAgentsMigrated(): Promise<void>   // idempotent: seeds from the 'llm' settings
// server/llm/model.ts
resolveAgent(job: Job, opts?: { agentId?: string; turnClass?: 'chat'|'small'|'debate' }): Promise<ResolvedAgent>
interface ResolvedAgent extends ResolvedModel { agent: Agent; billing: 'api' | 'plan'; release(): void; usedBackup(): boolean }
resolveModel(role: 'chat' | 'quick')     // kept as a shim: chat→'chat', quick→'small'
```

- [ ] **Step 1: Add the schema and migration.** Generate it with `npx drizzle-kit generate` in apps/web.
- [ ] **Step 2: Implement `agents.ts`.** Jobs are stored in `app_settings` under key `agent_jobs`.
  - Seed when the agents table is empty and `llm` settings exist. Create one agent per distinct selection, named `<model id>` with `toolAccess: 'full'`. Assign chat, strategy, risk and debate_deep to the chat model's agent, and debate_fast and small to the quick model's agent.
  - Run the seed from the same startup hook as `importLlmEnvOnce`.
  - Deletion is refused while a job or another agent's backup references the agent.
- [ ] **Step 3: Implement `runner-model.ts`** as a `LanguageModelV3` with `provider: agent.engine.kind`.
  - `doStream(options)` checks whether the prompt ends in tool-result messages whose `toolCallId`s belong to this instance's paused turn. If so, it posts them to `/turns/:id/results`. Otherwise it renders `options.prompt` and posts `/turns`:
    - System messages are joined into `system`, with `agent.instructions` appended.
    - Earlier turns go in `<earlier_conversation>` with role labels. A tool call is rendered as `[tool name(input) → output truncated to 2,000 chars]`.
    - The last user message comes after the block as `Current message from the owner:`.
  - Map events to stream parts:
    - `text-delta` → `text-start`/`text-delta`/`text-end`
    - `tool-call` → `tool-call` with `input: JSON.stringify(input)`
    - `paused` → `finish` with `unified: 'tool-calls'`
    - `finish` → `finish` with `stop`, or an `error` part carrying a typed `AgentUnavailableError` for `limit` and `signed-out`
  - `doGenerate` collects the `doStream` output. Honour `responseFormat` json by passing `outputSchema` and returning the `output` as text.
  - `release()` sends `DELETE` for any paused turn.
- [ ] **Step 4: Implement `backup-model.ts`.** `withBackup(primary, backup)` returns a `LanguageModelV3`. The first `doStream` that fails with `AgentUnavailableError` before any part is emitted is retried on the backup, but only while no earlier step in this instance has produced text or a tool call. `usedBackup()` reports whether that happened.
- [ ] **Step 5: Implement `resolveAgent`.**
  - API engines reuse `buildLanguageModel`.
  - Runner engines get `spec` set to `<engine>/<modelId>` and `billing: 'plan'`.
  - The `turnClass` header is passed to the runner.
  - `supportsForcedToolChoice` returns false for runner engines.
- [ ] **Step 6: Update `recordUsageSafely`.** It takes `billing`. Plan rows store `estimatedCostUsd: null` and `billing: 'plan'`.
- [ ] **Step 7: Run typecheck** with `cd apps/web && npx nuxi typecheck`. Expected: no errors.
- [ ] **Step 8: Commit** `feat(web): agents, jobs and runner-backed model`.

### Task 4: Wire every web job to agents

**Files:** Modify `server/api/chat.post.ts`, `server/api/algo/codegen.post.ts`, `server/llm/risk-report.ts`, `server/lib/chat-title.ts`, `server/lib/chat-memory-extract.ts`, `server/lib/contextual-news-angles.ts`, `server/api/chat-context.post.ts`, `server/api/internal/llm-config.get.ts`, plus `server/llm/tools.ts`'s `usage_summary` and `pages/usage.vue` data.

- [ ] **Step 1: Update `chat.post.ts`.**
  - Read `body.agentId`. Use it, or the thread's `agent_id`, or the chat job, and store it on the thread.
  - Filter tools by `toolAccess`: `none` → `{}`, `read` → only catalog entries with `access === 'read'`.
  - Pass `webSearch` through the agent.
  - Add `messageMetadata` `{ agent: name, viaBackup }` to the finish part.
  - Call `resolved.release()` in `onFinish` and on abort.
  - Record usage with `billing`.
- [ ] **Step 2: Update codegen, risk report and the small tasks** to use jobs `strategy`, `risk` and `small` (small tasks with turn class `small`), and record usage with `billing`.
- [ ] **Step 3: Update `internal/llm-config`.** It returns `{ deep: WireAgent, fast: WireAgent }`, where `WireAgent` is the existing `{ kind, model_id, api_key, base_url }` for API agents and `{ kind: 'claude-code' | 'codex', model_id, effort, instructions, web_search, agent_name }` otherwise. Add a `GET /api/internal/agents/:id` route so a resumed run can fetch the agents it recorded.
- [ ] **Step 4: Update usage reporting.** `/usage` and `usage_summary` show plan rows as tokens with "included in plan", and exclude them from dollar totals.
- [ ] **Step 5: Rebuild web, run typecheck, then commit** `feat(web): run chat, strategy, risk and small tasks on agents`.

### Task 5: Settings and chat interface

**Files:**
- Modify `app/pages/settings.vue`
- Create `app/components/settings/EnginesSettings.vue`, `AgentsSettings.vue`, `AgentFormModal.vue`, `JobsSettings.vue`
- Create `server/api/agents/*` (CRUD) and `server/api/engines/*` (proxies to the runner's status, token, login, logout, models and test endpoints)
- Modify the chat composer in `app/pages/index.vue` (agent picker, and the agent name on each reply), plus the header model badge

- [ ] **Step 1: Write the engine routes.** The Claude token is forwarded and never stored or logged by web. The Test route runs a one-word turn through `resolveAgent`.
- [ ] **Step 2: Build the models tab.** Its sections are Engines (providers plus the two sign-in cards with status, the token paste field, the device-code link and code, Test and Sign out), Agents (list and form modal) and Jobs (six selects).
  - Turning on web search for an agent with Full tool access shows a warning.
  - Picking a backup on an API engine shows a cost note.
  - Settings refuses an agent with `none` access for `debate_fast`.
- [ ] **Step 3: Add the chat agent picker.** It sits beside the send button and is hidden when there is only one agent. Each assistant reply shows `metadata.agent`, plus "via backup" when that applies.
- [ ] **Step 4: Update the README** Model providers section: it becomes Engines, agents and jobs, covering sign-in steps, the Cost section's plan rows, and the architecture diagram with runner and egress.
- [ ] **Step 5: Rebuild web, screenshot the models tab empty and filled and the chat picker at 360 px and desktop, then commit** `feat(web): engines, agents and jobs settings with chat picker`.

### Task 6: Debate on agents

**Files:**
- Create `apps/api/app/services/agents/runner_model.py`
- Modify `llm_config.py`, `graph.py:465-485`, `routers/agents.py` (cost and the agents recorded on the run), `agent_runs` via a web migration (`agents jsonb` column), and `cost_cap.py` if needed

**Interfaces:** `RunnerChatModel(BaseChatModel)` with fields `engine`, `model_id`, `effort`, `instructions`, `web_search` and `turn_class='debate'`. It implements `_generate` and `_agenerate` with the same resume-or-start rule as `runner-model.ts`: an `AIMessage` with `tool_calls` and ids equal to the runner `callId`s, and `usage_metadata` filled in. `bind_tools` stores the tool schemas via `convert_to_openai_tool`.

- [ ] **Step 1: Implement `runner_model.py`** with `httpx` streaming. `limit` and `signed-out` outcomes raise `AgentUnavailable`, which the run router turns into a resumable stop that says which engine stopped and its reset time.
- [ ] **Step 2: Update `build_role_model`.** It returns `RunnerChatModel` for runner kinds. The run's `reasoning_effort` and `deep_thinking` override the agent's effort.
- [ ] **Step 3: Change debate costing.**
  - Price tokens per role: give each of the deep and fast models its own `UsageAccumulator`.
  - Count only API-billed roles in `cost_usd`.
  - Store plan tokens on the run as `plan_tokens_in` and `plan_tokens_out` (web migration).
  - The run page shows "included in plan" for those tokens.
- [ ] **Step 4: Record and reuse agents on resume.** Store the run's agent ids on the run. A resume uses them through `/api/internal/agents/:id`. If an agent is unavailable at resume, the resume button offers its backup.
- [ ] **Step 5: Rebuild api, run `uv run pytest` for the existing suite, then commit** `feat(api): run the debate on agents`.

### Task 7: Real Playwright tests and sign-off

**Files:** Create `apps/web/tests/e2e/agents.spec.ts`. It runs against the compose stack with real engine logins, skips an engine that is not signed in, and is never run in CI.

- [ ] **Step 1: Write the tests:**
  - **settings:** create agents "Claude", "Codex" and "Codex read-only" (`read`), assign them to jobs, and check that the sign-in cards show signed in.
  - **chat × each engine:** "What is NVDA's price and AAPL's?" shows two `market_snapshot` cards before the final text, and the reply label shows the agent.
  - **history:** a follow-up, "Which of the two is higher?", answers using the earlier numbers.
  - **slash:** `/ta NVDA` shows a technical-analysis card and an answer.
  - **read-only:** "Buy 1 share of AAPL on paper" on Codex read-only shows no trade card and explains that it can't.
  - **live confirmation:** on Claude, a REAL order without the phrase is refused by the tool result. Only the refusal path runs; no real order is placed.
  - **Stop:** stopping a reply mid-stream leaves no running card.
  - **fallback:** with the runner container stopped (`docker compose stop runner`, restarted after), a Claude agent whose backup is the API agent replies, labelled "via backup". An agent with no backup shows the unreachable message.
  - **debate:** starting a debate on NVDA with debate_deep and debate_fast on runner agents finishes with a rating, confidence and four reports. The run page shows "included in plan".
  - **strategy:** the strategy editor assistant returns a `propose_config` card.
- [ ] **Step 2: Run** `cd apps/web && npx playwright test tests/e2e/agents.spec.ts`. Expected: all pass. Fix failures at the root.
- [ ] **Step 3: Run the existing evals** (`EVAL_LLM=1 … vitest run tests/eval`) with the chat job on each runner agent, and compare against their gates.
- [ ] **Step 4: Commit** `test(e2e): agents on Claude Code, Codex and API`.
