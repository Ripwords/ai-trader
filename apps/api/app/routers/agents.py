"""POST /agents/run — synchronous NDJSON stream of a TradingAgents run.

Persistence (Task 8): when ``app.state.checkpointer`` is wired (lifespan opens
an :class:`AsyncPostgresSaver`), every run writes LangGraph checkpoints scoped
to ``thread_id == run_id``. Two endpoints leverage that:

- ``POST /agents/run/{run_id}/resume`` — replay from the latest checkpoint
  (LangGraph's ``astream(None, config={"configurable": {"thread_id": run_id}})``).
- ``DELETE /agents/run/{run_id}`` — cancel an in-flight run via a
  process-local task registry. Returns ``cancelled=False`` for unknown ids
  (no error: the registry is intentionally short-lived).

Admission and cancellation are **process-local** — fine
for v1's single-process api container, but wrong for a scaled-out deployment.
A scaled deployment needs a broadcast cancel signal (Postgres LISTEN/NOTIFY,
Redis pub/sub, etc); call out the assumption when scaling planning happens.
"""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from contextlib import aclosing
from datetime import date as date_t
from typing import Any, AsyncIterator, Awaitable, Callable

from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from starlette.types import Send

from app.schemas.agents import BacktestRequest, RunRequest, owner_context_from_config
from app.services.agents import backtest as backtest_mod
from app.services.agents import graph as graph_mod
from app.services.agents import llm_config
from app.services.agents import pricing as pricing_mod
from app.services.agents import prompts as prompts_mod
from app.services.agents import toolkit as toolkit_mod
from app.services.agents.admission import debate_slot
from app.services.agents.cost_cap import DailyCapExceeded, assert_under_daily_cap
from app.services.agents.heartbeat import HEARTBEAT, with_heartbeats
from app.services.agents.llm_config import RoleModel
from app.services.agents.streaming import translate_chunks
from app.services.agents.usage import UsageAccumulator
from app.settings import get_settings

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/agents", tags=["agents"])


# Process-local registry of in-flight ``run_id -> asyncio.Task`` pairs. Only
# populated while a graph is waiting or running.
_active_runs: dict[str, asyncio.Task[Any]] = {}

# Well under undici's 300 s body timeout and nginx's 60 s read timeout.
HEARTBEAT_INTERVAL_S = 15.0


def _line(event: dict[str, Any]) -> bytes:
    return (json.dumps(event) + "\n").encode()


def _heartbeat_line() -> bytes:
    return _line({"type": "heartbeat"})


def _api_role(run_models: llm_config.RunModels) -> RoleModel | None:
    """The role whose rates price the run's API-billed tokens: the deep one,
    unless it runs on a plan. Plan tokens are counted apart and never priced,
    so a debate on Claude Code or Codex costs nothing against the daily cap."""
    for role in (run_models.chat, run_models.quick):
        if role is not None and not role.on_plan:
            return role
    return None


def _compute_run_cost(tokens_in: int, tokens_out: int, chat: RoleModel | None) -> float:
    """Price a (tokens_in, tokens_out) pair at the run's chat model rates.

    Pricing keys are Settings provider kinds (``deepseek``, ``google``), not
    TradingAgents' registry names (``litellm``, ``google_genai``).

    An unknown model (no pricing entry, a kind with no pricing table such as
    OpenRouter, or a run that never fetched its models) is charged at
    conservative fallback rates from settings (``AGENTS_FALLBACK_INPUT_USD_PER_1M``
    / ``AGENTS_FALLBACK_OUTPUT_USD_PER_1M``) with a warning — never ``0.0``,
    so an unknown model can't free-ride under the daily cap. Token totals land in the DB regardless.
    """
    def _fallback(reason: str) -> float:
        settings = get_settings()
        cost = (
            settings.AGENTS_FALLBACK_INPUT_USD_PER_1M * tokens_in
            + settings.AGENTS_FALLBACK_OUTPUT_USD_PER_1M * tokens_out
        ) / 1_000_000
        logger.warning(
            "%s; charging conservative fallback rates "
            "($%.2f in / $%.2f out per 1M tokens) -> cost_usd=%.6f",
            reason,
            settings.AGENTS_FALLBACK_INPUT_USD_PER_1M,
            settings.AGENTS_FALLBACK_OUTPUT_USD_PER_1M,
            cost,
        )
        return float(cost)

    if chat is None:
        return _fallback("the run never fetched its models")
    cost = pricing_mod.price_run(chat.kind, chat.model_id, tokens_in, tokens_out)
    if cost is None:
        return _fallback(f"no pricing entry for {chat.kind}/{chat.model_id}")
    return float(cost)


def _check_bearer(authorization: str | None) -> None:
    settings = get_settings()
    if authorization != f"Bearer {settings.INTERNAL_BEARER}":
        raise HTTPException(status_code=401, detail="Unauthorized")


@router.get("/prompts/defaults")
async def prompt_defaults(
    authorization: str | None = Header(default=None),
) -> dict[str, prompts_mod.PromptDefault]:
    """The debate prompts' default text and ``{placeholders}``, for Settings →
    Prompts. Node prompts are the raw ``.md`` without the language line."""
    _check_bearer(authorization)
    return prompts_mod.prompt_defaults()


class _DebateResponse(StreamingResponse):
    async def stream_response(self, send: Send) -> None:
        # Starlette can lose the client while sending a yielded line.
        async with aclosing(self.body_iterator):
            await super().stream_response(send)


def _debate_response(
    request: Request,
    run_id: str,
    symbol: str,
    config: dict,
    build: Callable[[UsageAccumulator], Awaitable[AsyncIterator[dict]]],
    *,
    user_id: str | None = None,
    resume: bool = False,
) -> StreamingResponse:
    usage = UsageAccumulator()
    lock = request.app.state.debate_lock
    waiting_node = "Waiting for another debate to finish"
    start = {"type": "run-start", "run_id": run_id, "symbol": symbol, "config": config}

    async def events(models: llm_config.RunModels) -> AsyncIterator[dict]:
        task = asyncio.current_task()
        if task is not None:
            _active_runs[run_id] = task
        try:
            waiting = lock.locked()
            if waiting:
                if not resume:
                    yield start
                yield {"type": "node-start", "node": waiting_node}
            async with debate_slot(lock, models):
                if waiting:
                    if await request.is_disconnected():
                        return
                    yield {"type": "node-end", "node": waiting_node, "summary": "Starting debate"}
                async with request.app.state.pg_pool.acquire() as conn:
                    await assert_under_daily_cap(conn, user_id, get_settings().AGENTS_DAILY_COST_USD_CAP)
                chunks = await build(usage)
                async for event in translate_chunks(chunks, run_id=run_id, symbol=symbol, config=config):
                    if event["type"] != "run-start" or not (resume or waiting):
                        yield event
        except DailyCapExceeded as exc:
            if not resume and not waiting:
                yield start
            yield {"type": "error", "message": str(exc)}
        except asyncio.CancelledError:
            yield {"type": "error", "message": "cancelled"}
        except Exception as exc:  # noqa: BLE001 - surface graph failures on the stream
            logger.exception("agents run %s failed: %s", run_id, exc)
            yield {"type": "error", "message": str(exc)}
        finally:
            if _active_runs.get(run_id) is task:
                _active_runs.pop(run_id, None)

    async def stream() -> AsyncIterator[bytes]:
        models = llm_config.track_run_models()
        async with aclosing(with_heartbeats(events(models), HEARTBEAT_INTERVAL_S)) as beats:
            async for event in beats:
                if await request.is_disconnected():
                    return
                yield _heartbeat_line() if event is HEARTBEAT else _line(event)
        cost = _compute_run_cost(usage.tokens_in, usage.tokens_out, _api_role(models))
        yield _line({
            "type": "run-end",
            "run_id": run_id,
            "tokens_in": usage.tokens_in,
            "tokens_out": usage.tokens_out,
            "cost_usd": cost,
            "plan_tokens_in": usage.plan_tokens_in,
            "plan_tokens_out": usage.plan_tokens_out,
        })

    return _DebateResponse(stream(), media_type="application/x-ndjson")


@router.post("/run")
async def run_agents(
    body: RunRequest,
    request: Request,
    authorization: str | None = Header(default=None),
    x_user_id: str | None = Header(default=None, alias="x-user-id"),
) -> StreamingResponse:
    _check_bearer(authorization)
    # Accept the run_id from the Nuxt proxy so both layers share one canonical
    # uuid (the proxy minted it when INSERTing agent_runs). Falling back to a
    # fresh uuid would orphan the agent_messages tee from the row the browser
    # links to via ?run=<id>.
    run_id = body.run_id or str(uuid.uuid4())
    trade_date = body.trade_date or date_t.today()

    # Fail closed: without an asyncpg pool the daily cost cap can't be
    # checked, so refuse to start the run at all (503 before any streaming).
    pool = getattr(request.app.state, "pg_pool", None)
    if pool is None:
        logger.error(
            "refusing agents run %s: pg pool unavailable (DATABASE_URL unset "
            "or pool creation failed at startup) — the daily cost cap cannot "
            "be enforced without it",
            run_id,
        )
        raise HTTPException(
            status_code=503,
            detail="db not ready — cost cap cannot be enforced, refusing run",
        )

    if not x_user_id:
        logger.warning("agents run %s has no x-user-id; enforcing the global daily cap", run_id)
    config = {
        "max_debate_rounds": body.max_debate_rounds,
        "max_risk_discuss_rounds": body.max_risk_discuss_rounds,
        "deep_thinking": body.deep_thinking,
        "reasoning_effort": body.reasoning_effort,
        "response_language": body.response_language,
        "selected_analysts": body.selected_analysts,
    }

    async def build(usage: UsageAccumulator) -> AsyncIterator[dict]:
        opend = getattr(request.app.state, "opend_client", None)
        checkpointer = getattr(request.app.state, "checkpointer", None)
        # The Nuxt proxy resolves and forwards company_name; a direct API
        # caller may not, so resolve it here before the graph starts (fail
        # soft — None just means ticker-only labelling).
        company_name = body.company_name
        if not company_name:
            company_name = await toolkit_mod.resolve_company_name(body.symbol)
        graph = await graph_mod.build_graph_locked(
            opend,
            max_debate_rounds=body.max_debate_rounds,
            max_risk_discuss_rounds=body.max_risk_discuss_rounds,
            deep_thinking=body.deep_thinking,
            reasoning_effort=body.reasoning_effort,
            response_language=body.response_language,
            selected_analysts=body.selected_analysts,
            company_name=company_name,
            owner_context=body.owner_context,
            checkpointer=checkpointer,
            run_id=run_id,
        )
        config["models"] = getattr(getattr(graph, "config", None), "llm_provider", None)
        return graph_mod.run_graph(
            graph, body.symbol, trade_date, body.max_debate_rounds, body.deep_thinking,
            run_id=run_id, usage=usage,
        )

    return _debate_response(request, run_id, body.symbol, config, build, user_id=x_user_id)


@router.post("/backtest")
async def trigger_backtest(
    body: BacktestRequest,
    request: Request,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """Run the agents pipeline over a list of historical (symbol, date) pairs.

    Synchronous (no streaming) — the caller waits up to several minutes
    for all pairs to complete. Returns aggregate stats + per-pair results.

    Honest scope: this is a methodology validator, not a portfolio
    simulator. Each pair is independent, no slippage / fills modeled.
    Sequential by design (toolkit module-globals + cost cap).
    """
    _check_bearer(authorization)
    pool = getattr(request.app.state, "pg_pool", None)
    if pool is None:
        raise HTTPException(
            status_code=503,
            detail="db not ready — cost cap cannot be enforced, refusing backtest",
        )
    settings = get_settings()

    async def cap_check() -> None:
        async with pool.acquire() as conn:
            await assert_under_daily_cap(conn, None, settings.AGENTS_DAILY_COST_USD_CAP)

    opend = getattr(request.app.state, "opend_client", None)
    pairs = [
        backtest_mod.BacktestPair(symbol=p.symbol, trade_date=p.trade_date)
        for p in body.pairs
    ]
    agg = await backtest_mod.run_backtest(
        pairs,
        opend=opend,
        horizon_days=body.horizon_days,
        max_debate_rounds=body.max_debate_rounds,
        max_risk_discuss_rounds=body.max_risk_discuss_rounds,
        deep_thinking=body.deep_thinking,
        reasoning_effort=body.reasoning_effort,
        response_language=body.response_language,
        selected_analysts=body.selected_analysts,
        cap_check=cap_check,
        debate_lock=request.app.state.debate_lock,
    )
    return {
        "n_runs":         agg.n_runs,
        "n_correct":      agg.n_correct,
        "n_wrong":        agg.n_wrong,
        "n_neutral":      agg.n_neutral,
        "n_errors":       agg.n_errors,
        "warnings":       [backtest_mod.LOOKAHEAD_WARNING],
        "total_alpha":    agg.total_alpha,
        "avg_alpha":      agg.avg_alpha,
        "win_rate":       agg.win_rate,
        "total_tokens_in":  agg.total_tokens_in,
        "total_tokens_out": agg.total_tokens_out,
        "runs": [
            {
                "symbol":            r.symbol,
                "trade_date":        r.trade_date.isoformat(),
                "rating":            r.rating,
                "confidence":        r.confidence,
                "realized_return":   r.realized_return,
                "benchmark_return":  r.benchmark_return,
                "alpha":             r.alpha,
                "outcome":           r.outcome,
                "tokens_in":         r.tokens_in,
                "tokens_out":        r.tokens_out,
                "error":             r.error,
            }
            for r in agg.runs
        ],
    }


@router.delete("/run/{run_id}")
async def cancel_run(
    run_id: str,
    authorization: str | None = Header(default=None),
) -> dict[str, bool]:
    """Cancel an in-flight run by id.

    Returns ``{ok: True, cancelled: True}`` if the task was found and
    cancellation was issued, or ``{ok: True, cancelled: False}`` if the run
    isn't tracked here (already finished, ran on another worker, or never
    existed). A cancelled stream ends with ``error: cancelled`` then
    ``run-end``, which is how the web tee records the cancellation.
    """
    _check_bearer(authorization)
    task = _active_runs.pop(run_id, None)
    if task is not None and not task.done():
        task.cancel()
        return {"ok": True, "cancelled": True}
    return {"ok": True, "cancelled": False}


@router.post("/run/{run_id}/resume")
async def resume_run(
    run_id: str,
    request: Request,
    authorization: str | None = Header(default=None),
) -> StreamingResponse:
    """Resume a previously-failed/cancelled run from its last checkpoint.

    Streams the same events as a fresh run (minus ``run-start``, which the
    client already holds) via :func:`graph_mod.resume_graph`. Without a
    checkpoint for ``run_id`` LangGraph has nothing to continue, and the
    stream ends with an ``error`` event.
    """
    _check_bearer(authorization)
    pool = getattr(request.app.state, "pg_pool", None)
    if pool is None:
        raise HTTPException(status_code=503, detail="db not ready")
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            "SELECT symbol, trade_date, config FROM agent_runs WHERE id = $1",
            run_id,
        )
    if not row:
        raise HTTPException(status_code=404, detail="run not found")
    live = _active_runs.get(run_id)
    if live is not None and not live.done():
        raise HTTPException(status_code=409, detail="run is still in flight")

    symbol = row["symbol"]
    trade_date = row["trade_date"]
    cfg = row["config"] or {}
    if isinstance(cfg, str):
        # asyncpg returns ``jsonb`` columns as strings unless you register a
        # codec; agent_runs.config is jsonb, so harden against either.
        try:
            cfg = json.loads(cfg)
        except json.JSONDecodeError:
            cfg = {}

    async def build(usage: UsageAccumulator) -> AsyncIterator[dict]:
        graph = await graph_mod.build_graph_locked(
            getattr(request.app.state, "opend_client", None),
            max_debate_rounds=int(cfg.get("max_debate_rounds", 1)),
            max_risk_discuss_rounds=int(cfg.get("max_risk_discuss_rounds", 1)),
            deep_thinking=bool(cfg.get("deep_thinking", True)),
            reasoning_effort=cfg.get("reasoning_effort", "medium"),
            response_language=cfg.get("response_language", "en-US"),
            selected_analysts=cfg.get("selected_analysts"),
            company_name=cfg.get("company_name"),
            owner_context=owner_context_from_config(cfg.get("owner_context")),
            checkpointer=getattr(request.app.state, "checkpointer", None),
            run_id=run_id,
        )
        return graph_mod.resume_graph(graph, symbol, trade_date, run_id=run_id, usage=usage)

    return _debate_response(request, run_id, symbol, cfg, build, resume=True)
