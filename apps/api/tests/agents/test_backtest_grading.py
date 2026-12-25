"""A pair with no decision is an error, and errors stay out of the averages."""

from __future__ import annotations

from datetime import date

import pytest

from app.services.agents import backtest as backtest_mod
from app.services.agents import graph as graph_mod
from app.services.agents.realized_return import RealizedReturn


@pytest.mark.asyncio
async def test_a_run_without_a_decision_is_not_graded_as_hold(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_build(*_a, **_kw):
        return object()

    decisions = iter([{"values": {"decision": {"rating": "buy", "confidence": 70, "rationale": "r"}}}, None])

    async def fake_stream(*_a, **_kw):
        event = next(decisions)
        if event:
            yield event

    async def fake_return(**_kw):
        return RealizedReturn(realized_return=5.0, benchmark_return=1.0, alpha=4.0, outcome="correct")

    monkeypatch.setattr(graph_mod, "build_graph_locked", fake_build)
    monkeypatch.setattr(graph_mod, "run_graph", fake_stream)
    monkeypatch.setattr(backtest_mod, "compute_realized_return", fake_return)

    pairs = [backtest_mod.BacktestPair(symbol=s, trade_date=date(2026, 1, 5)) for s in ("A", "B")]
    agg = await backtest_mod.run_backtest(pairs, opend=object())

    assert "without a decision" in (agg.runs[1].error or "")
    assert (agg.n_runs, agg.n_errors, agg.n_correct, agg.n_neutral) == (2, 1, 1, 0)
    assert agg.avg_alpha == 4.0
