"""Web refuses the models once the day's spending is at the owner's limit.
Every path that spends asks web first: a run, a resume and each backtest pair."""

from __future__ import annotations

import json
from collections.abc import Callable
from datetime import date
from typing import Any

import httpx
import pytest
from httpx import ASGITransport, AsyncClient

from app.services.agents import backtest as backtest_mod
from app.services.agents import graph as graph_mod
from app.services.agents import llm_config
from tests.agents.test_resume_options import _RowPool
from tests.conftest import llm_config_wire

MESSAGE = "Today's AI spending reached the daily limit of $5.00."
REFUSAL = {
    "statusCode": 409,
    "statusMessage": "daily_limit_reached",
    "message": MESSAGE,
    "data": {"code": "daily_limit_reached"},
}


def _web(monkeypatch: pytest.MonkeyPatch, answer: Callable[[], httpx.Response]) -> None:
    monkeypatch.setattr(llm_config, "_transport", httpx.MockTransport(lambda _request: answer()))


@pytest.fixture
def built(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    calls: list[Any] = []

    def fake_build(*_a: Any, **_kw: Any) -> None:
        calls.append(1)
        raise RuntimeError("stop before running the graph")

    monkeypatch.setattr(graph_mod, "build_graph", fake_build)
    return calls


async def _stream(monkeypatch: pytest.MonkeyPatch, path: str, body: dict[str, Any] | None) -> list[dict[str, Any]]:
    monkeypatch.setenv("INTERNAL_BEARER", "test-bearer")
    from app.main import create_app
    from app.settings import get_settings

    get_settings.cache_clear()
    app = create_app()
    app.state.pg_pool = _RowPool({})
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        async with c.stream("POST", path, json=body, headers={"authorization": "Bearer test-bearer"}) as r:
            assert r.status_code == 200
            return [json.loads(line) async for line in r.aiter_lines() if line.strip()]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "body", "events"),
    [
        ("/agents/run", {"symbol": "NVDA", "company_name": "NVIDIA"}, ["run-start", "error", "run-end"]),
        ("/agents/run/run-1/resume", None, ["error", "run-end"]),
    ],
)
async def test_a_debate_over_the_limit_never_reaches_the_graph(
    monkeypatch: pytest.MonkeyPatch, built: list[Any], path: str, body: dict[str, Any] | None, events: list[str],
) -> None:
    _web(monkeypatch, lambda: httpx.Response(409, json=REFUSAL))
    lines = await _stream(monkeypatch, path, body)
    assert [e["type"] for e in lines] == events
    assert lines[-2]["message"] == MESSAGE
    assert lines[-1]["cost_usd"] == 0
    assert built == []


@pytest.mark.asyncio
async def test_a_backtest_asks_before_every_pair(monkeypatch: pytest.MonkeyPatch, built: list[Any]) -> None:
    answers = [httpx.Response(200, json=llm_config_wire()), *(httpx.Response(409, json=REFUSAL) for _ in range(2))]
    _web(monkeypatch, lambda: answers.pop(0))
    pairs = [backtest_mod.BacktestPair(symbol=s, trade_date=date(2026, 1, 5)) for s in ("A", "B", "C")]
    agg = await backtest_mod.run_backtest(pairs, opend=None)
    assert len(built) == 1
    assert [r.error for r in agg.runs] == ["stop before running the graph", MESSAGE, MESSAGE]
