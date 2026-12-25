"""Sequential backtest harness for the TradingAgents pipeline.

Given a list of ``(symbol, trade_date)`` pairs, runs each through the
agents pipeline, captures the final decision, computes realized return vs
SPY over ``horizon_days``, and aggregates win-rate / alpha statistics.

Honest scope: this is a "did the methodology beat SPY on these N
historical setups?" tool, not a full portfolio simulator. We don't model
intraday fills, slippage, position sizing, capital constraints, or
multi-symbol portfolios. Each pair is treated independently; the
aggregate is just the average of per-pair alphas.

The agents read today's fundamentals, filings and news, whatever the trade
date: those sources have no as-of view. A past date therefore leaks the
future into the decision and flatters the result (``LOOKAHEAD_WARNING``).

Sequential by design — concurrent runs would race the toolkit's
module-global monkey-patches and the daily cost cap. A 10-pair backtest
at typical Sonnet+Haiku rates costs ~$3-8 and takes 5-15 minutes.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from datetime import date
from typing import Any, Awaitable, Callable

from app.services.agents import graph as graph_mod
from app.services.agents import llm_config
from app.services.agents.admission import debate_slot
from app.services.agents.realized_return import RealizedReturn, compute_realized_return
from app.services.agents.toolkit import OpenDClient
from app.services.agents.usage import UsageAccumulator

logger = logging.getLogger(__name__)

LOOKAHEAD_WARNING = (
    "The agents read current fundamentals, filings and news, not what was known "
    "on the trade date. These results are flattered by hindsight and are not "
    "evidence that the method would have beaten SPY."
)


@dataclass
class BacktestPair:
    """One historical (symbol, date) input."""

    symbol: str
    trade_date: date


@dataclass
class BacktestRunResult:
    """One pair's outcome — agent's verdict + realized return."""

    symbol: str
    trade_date: date
    rating: str
    confidence: int | None
    realized_return: float
    benchmark_return: float
    alpha: float
    outcome: str
    tokens_in: int
    tokens_out: int
    error: str | None = None


@dataclass
class BacktestAggregate:
    """Aggregate stats across all pair results."""

    n_runs: int = 0
    n_correct: int = 0
    n_wrong: int = 0
    n_neutral: int = 0
    # Pairs with no graded result; they are in n_runs but in no other count.
    n_errors: int = 0
    total_alpha: float = 0.0
    avg_alpha: float = 0.0
    total_tokens_in: int = 0
    total_tokens_out: int = 0
    runs: list[BacktestRunResult] = field(default_factory=list)

    @property
    def win_rate(self) -> float:
        actionable = self.n_correct + self.n_wrong
        return (self.n_correct / actionable) if actionable > 0 else 0.0


async def _consume_decision(events_iter: Any) -> tuple[str, int | None, str]:
    """Drain the run_graph stream and return ``(rating, confidence, rationale)``.

    The stream yields normalized chunks; we only care about the one with
    a ``decision`` payload. Raises when none arrives: a failed run is an
    error, not a HOLD to be graded.
    """
    rating: str | None = None
    confidence, rationale = None, ""
    async for chunk in events_iter:
        values = (chunk or {}).get("values") or {}
        d = values.get("decision")
        if d:
            rating = d.get("rating", "hold")
            confidence = d.get("confidence")
            rationale = d.get("rationale", "")
    if rating is None:
        raise RuntimeError("the run ended without a decision")
    return rating, confidence, rationale


async def run_backtest(
    pairs: list[BacktestPair],
    *,
    opend: OpenDClient | None,
    horizon_days: int = 7,
    max_debate_rounds: int = 1,
    max_risk_discuss_rounds: int = 1,
    deep_thinking: bool = True,
    reasoning_effort: str = "medium",
    response_language: str = "en-US",
    selected_analysts: list[str] | None = None,
    cap_check: Callable[[], Awaitable[None]] | None = None,
    debate_lock: asyncio.Lock | None = None,
) -> BacktestAggregate:
    """Run each (symbol, date) sequentially. Returns aggregate stats.

    Per-pair failures (graph crash, kline fetch error, parse error)
    surface in :attr:`BacktestRunResult.error` and count toward ``n_runs``
    and ``n_errors`` only, never toward the average alpha or the neutral
    count. The next pair runs regardless.

    ``cap_check`` runs before every pair; each pair is a full paid pipeline
    run, so the daily cost cap is re-checked per pair rather than once for
    the batch. When it raises, the remaining pairs are recorded as
    ``error`` rows instead of being run.
    """
    agg = BacktestAggregate()
    lock = debate_lock or asyncio.Lock()
    cap_error: str | None = None

    for p in pairs:
        result = BacktestRunResult(
            symbol=p.symbol,
            trade_date=p.trade_date,
            rating="hold",
            confidence=None,
            realized_return=0.0,
            benchmark_return=0.0,
            alpha=0.0,
            outcome="neutral",
            tokens_in=0,
            tokens_out=0,
        )
        usage = UsageAccumulator()
        try:
            async with debate_slot(lock, llm_config.track_run_models()):
                if cap_check is not None and cap_error is None:
                    try:
                        await cap_check()
                    except Exception as e:  # noqa: BLE001
                        cap_error = str(e)
                if cap_error is not None:
                    raise RuntimeError(cap_error)
                graph = await graph_mod.build_graph_locked(
                    opend,
                    max_debate_rounds=max_debate_rounds,
                    max_risk_discuss_rounds=max_risk_discuss_rounds,
                    deep_thinking=deep_thinking,
                    reasoning_effort=reasoning_effort,
                    response_language=response_language,
                    selected_analysts=selected_analysts,
                )
                rating, confidence, _rationale = await _consume_decision(
                    graph_mod.run_graph(
                        graph,
                        p.symbol,
                        p.trade_date,
                        max_debate_rounds,
                        deep_thinking,
                        usage=usage,
                    )
                )
            result.rating = rating
            result.confidence = confidence

            # Compute realized return vs SPY at the configured horizon. If
            # the historical horizon hasn't elapsed yet (date in the future
            # or too recent), this raises and we surface the error.
            if opend is None:
                raise RuntimeError("opend client unavailable for return calc")
            realized: RealizedReturn = await compute_realized_return(
                opend=opend,
                symbol=p.symbol,
                trade_date=p.trade_date,
                rating=rating,
                horizon_days=horizon_days,
            )
            result.realized_return = realized.realized_return
            result.benchmark_return = realized.benchmark_return
            result.alpha = realized.alpha
            result.outcome = realized.outcome
        except Exception as e:  # noqa: BLE001
            logger.warning("backtest pair %s/%s failed: %s", p.symbol, p.trade_date, e)
            result.error = str(e)

        # A pair that failed part-way still spent its tokens.
        result.tokens_in = usage.tokens_in
        result.tokens_out = usage.tokens_out

        agg.runs.append(result)
        agg.n_runs += 1
        agg.total_tokens_in += result.tokens_in
        agg.total_tokens_out += result.tokens_out
        if result.error is not None:
            agg.n_errors += 1
            continue
        agg.total_alpha += result.alpha
        if result.outcome == "correct":
            agg.n_correct += 1
        elif result.outcome == "wrong":
            agg.n_wrong += 1
        else:
            agg.n_neutral += 1

    graded = agg.n_runs - agg.n_errors
    if graded > 0:
        agg.avg_alpha = agg.total_alpha / graded

    return agg
