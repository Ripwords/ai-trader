"""A LangGraph step can't return paused slots until all four analysts have run."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.main import create_app
from app.routers import agents
from app.schemas.agents import RunRequest
from tests.agents.test_resume_options import _RowPool


@pytest.fixture
def request_stub(monkeypatch):
    app = create_app()
    app.state.pg_pool = _RowPool({})
    monkeypatch.setattr(agents.graph_mod, "build_graph_locked", AsyncMock(return_value=object()))
    monkeypatch.setattr(agents, "HEARTBEAT_INTERVAL_S", 0.005)
    return SimpleNamespace(app=app, is_disconnected=AsyncMock(return_value=False))


async def fresh(request, run_id):
    return await agents.run_agents(
        RunRequest(symbol="AMD", company_name="AMD", run_id=run_id),
        request, "Bearer test-bearer", None,
    )


async def collect(response):
    return [json.loads(line) async for line in response.body_iterator]


async def test_four_paused_turns_cannot_be_split_between_graphs(monkeypatch, request_stub):
    slots = asyncio.Semaphore(4)
    paused = []
    stalled = []

    async def graph(_graph, symbol, *_args, **_kwargs):
        try:
            for _ in range(4):
                try:
                    async with asyncio.timeout(0.2):
                        await slots.acquire()
                except TimeoutError:
                    stalled.append(sorted(paused))
                    raise
                paused.append(symbol)
                await asyncio.sleep(0)
            # The tool step can only resume these turns after the fourth pause.
            await asyncio.sleep(0.025)
            yield {"values": {"decision": {"rating": "hold"}}}
        finally:
            while symbol in paused:
                paused.remove(symbol)
                slots.release()

    monkeypatch.setattr(agents.graph_mod, "run_graph", graph)
    monkeypatch.setattr(agents.graph_mod, "resume_graph", graph)
    run = await fresh(request_stub, "run")
    resume = await agents.resume_run("resume", request_stub, "Bearer test-bearer")
    first, second = await asyncio.gather(collect(run), collect(resume))
    assert not stalled, f"four slots deadlocked: {stalled}"
    for events in (first, second):
        assert [e["type"] for e in events if e["type"] != "heartbeat"][-2:] == ["decision", "run-end"]
    assert first[0]["type"] == "run-start"
    assert all(e["type"] != "run-start" for e in second)
    waiting = next(events for events in (first, second) if any(e["type"] == "node-start" for e in events))
    kinds = [e["type"] for e in waiting]
    assert "waiting" in waiting[kinds.index("node-start")]["node"].lower()
    assert kinds.index("node-start") < kinds.index("heartbeat") < kinds.index("node-end")
    assert not paused


async def test_wait_timeout_does_not_start_a_graph(monkeypatch, request_stub):
    from app.services.agents import admission

    assert admission.WAIT_SECONDS == 3600
    monkeypatch.setattr(admission, "WAIT_SECONDS", 0.02)
    async with request_stub.app.state.debate_lock:
        events = await collect(await fresh(request_stub, "late"))
    assert [e["type"] for e in events if e["type"] != "heartbeat"] == [
        "run-start", "node-start", "error", "run-end",
    ]
    assert "60 minutes" in events[-2]["message"]
    assert events[-1]["tokens_in"] == 0
    agents.graph_mod.build_graph_locked.assert_not_called()
    assert "late" not in agents._active_runs


@pytest.mark.parametrize("stop", ["disconnect", "close", "cancel"])
async def test_waiter_leaves_without_starting(stop, request_stub):
    lock = request_stub.app.state.debate_lock
    async with lock:
        stream = (await fresh(request_stub, "waiting")).body_iterator
        assert json.loads(await anext(stream))["type"] == "run-start"
        assert json.loads(await anext(stream))["type"] == "node-start"
        if stop == "close":
            await stream.aclose()
        elif stop == "disconnect":
            request_stub.is_disconnected.return_value = True
            assert [event async for event in stream] == []
        else:
            async def cancel():
                await asyncio.sleep(0)
                return await agents.cancel_run("waiting", "Bearer test-bearer")

            task = asyncio.create_task(cancel())
            events = [json.loads(line) async for line in stream]
            assert (await task)["cancelled"]
            assert events[-2] == {"type": "error", "message": "cancelled"}
            assert events[-1]["type"] == "run-end"
    await asyncio.sleep(0)
    assert not lock.locked()
    assert "waiting" not in agents._active_runs
    agents.graph_mod.build_graph_locked.assert_not_called()


async def test_closed_response_drops_waiter_even_when_sending_fails(request_stub):
    async def send(message):
        body = message.get("body")
        if body and json.loads(body)["type"] == "node-start":
            raise OSError("client left")

    async with request_stub.app.state.debate_lock:
        response = await fresh(request_stub, "gone")
        with pytest.raises(OSError, match="client left"):
            await response.stream_response(send)
    assert "gone" not in agents._active_runs
    agents.graph_mod.build_graph_locked.assert_not_called()


async def test_backtest_uses_same_admission_limit(monkeypatch, request_stub):
    from app.services.agents import admission

    monkeypatch.setattr(admission, "WAIT_SECONDS", 0.01)
    body = agents.BacktestRequest(pairs=[{"symbol": "AMD", "trade_date": "2026-01-05"}])
    async with request_stub.app.state.debate_lock:
        result = await agents.trigger_backtest(body, request_stub, "Bearer test-bearer")
    assert "60 minutes" in result["runs"][0]["error"]
    agents.graph_mod.build_graph_locked.assert_not_called()
