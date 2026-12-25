"""Tests for the live algo scheduler (paper-only).

The scheduler is built around three injected callables (get_klines,
get_position, place_paper_order). We don't test the asyncio loop driver
directly — we exercise `_tick` / `_fire` against fakes and the real
asyncpg pool that the rest of the algo code uses.
"""

from __future__ import annotations

import os
from datetime import datetime, timedelta
from typing import Any

import pytest

from app.schemas.algo import StrategyCreate
from app.services.algo import repo
from app.services.algo.scheduler import Scheduler


pytestmark = pytest.mark.asyncio


# --- fixtures -------------------------------------------------------------


@pytest.fixture(autouse=True)
def _bypass_market_hours(monkeypatch: pytest.MonkeyPatch) -> None:
    """Scheduler tests run at arbitrary wall-clock times; bypass the
    market-hours guard by default. Tests that exercise the guard remove
    the env var themselves."""
    monkeypatch.setenv("ALGO_MARKET_HOURS_BYPASS", "1")


@pytest.fixture
def algo_db_url(request: pytest.FixtureRequest) -> str:
    """DB URL for the scheduler's repo. Prefers a reachable DATABASE_URL
    (the compose stack); otherwise falls back to the session-scoped postgres
    testcontainer from conftest (skips only when Docker is unavailable too).

    Resolved in a SYNC fixture because ``pg_container`` bootstraps its schema
    via ``asyncio.run`` — it can't be requested from inside an async fixture's
    already-running event loop."""
    url = os.environ.get("DATABASE_URL")
    if url:
        import socket
        from urllib.parse import urlparse

        parsed = urlparse(url)
        try:
            with socket.create_connection(
                (parsed.hostname or "localhost", parsed.port or 5432), timeout=1
            ):
                return url
        except OSError:
            pass
    return str(request.getfixturevalue("pg_container"))


@pytest.fixture
async def db_pool(algo_db_url: str) -> Any:
    """Per-test repo pool (pytest-asyncio gives each test a fresh event loop,
    so we open AND close the pool per-test — asyncpg pools are loop-bound)."""
    pool = await repo.init_pool(algo_db_url)
    try:
        yield pool
    finally:
        async with pool.acquire() as conn:
            await conn.execute("DELETE FROM algo_signals")
            await conn.execute("DELETE FROM order_proposals")
            await conn.execute("DELETE FROM algo_runs")
            await conn.execute("DELETE FROM algo_strategies")
            await conn.execute(
                "DELETE FROM app_settings WHERE key = 'algo_kill_active'"
            )
        await repo.close_pool()


def _bar(ts: datetime, close: float) -> Any:
    """Minimal bar object matching the schema.quote.Bar shape the scheduler reads."""

    class B:
        def __init__(self) -> None:
            self.time = ts
            self.open = close
            self.high = close
            self.low = close
            self.close = close
            self.volume = 1
            self.turnover = float(close)

    return B()


# --- scheduler logic ------------------------------------------------------


async def _make_strategy(code: str, cadence: str = "1m") -> str:
    """Insert a strategy, flip enabled=True, and return its id."""
    from app.schemas.algo import StrategyUpdate

    s = await repo.create_strategy(
        StrategyCreate(
            name="t",
            symbol="US.NVDA",
            cadence=cadence,
            code=code,
            initial_capital=100_000,
            commission_bps=10,
            slippage_bps=5,
            sizing_mode="fixed_qty",
            sizing_value=1,
            pyramiding_max=1,
        )
    )
    await repo.update_strategy(s.id, StrategyUpdate(enabled=True))
    return s.id


async def test_tick_runs_strategy_and_records_buy_signal(db_pool: Any) -> None:
    sid = await _make_strategy(
        "def on_bar(c):\n"
        "    if c.bars['close'].iloc[-1] > c.bars['close'].iloc[-2]: c.buy(c.qty)\n"
        "    else: c.hold()\n"
    )

    placed: list[tuple[str, str, int]] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [
            _bar(datetime(2026, 1, 1), 100.0),
            _bar(datetime(2026, 1, 2), 110.0),
        ]

    async def fake_position(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append((sym, side, qty))
        return "ORD-1"

    sch = Scheduler(
        get_klines=fake_klines,
        get_position=fake_position,
        place_paper_order=fake_place,
    )
    await sch._tick()  # one synchronous tick

    assert placed == [("US.NVDA", "BUY", 1)]
    sigs = await repo.list_signals(strategy_id=sid)
    assert len(sigs) == 1
    assert sigs[0].side == "BUY"
    assert sigs[0].order_id == "ORD-1"
    assert sigs[0].error is None


async def test_disabled_strategy_does_not_fire(db_pool: Any) -> None:
    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n")
    from app.schemas.algo import StrategyUpdate

    await repo.update_strategy(sid, StrategyUpdate(enabled=False))

    placed: list[tuple[str, str, int]] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_pos(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append((sym, side, qty))
        return "X"

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()
    assert placed == []


async def test_kill_switch_blocks_order_but_records_signal(db_pool: Any) -> None:
    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n")
    await repo.set_kill_active(True)

    placed: list[Any] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_pos(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append((sym, side, qty))
        return "X"

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()

    assert placed == []  # kill switch must block the place_order call
    sigs = await repo.list_signals(strategy_id=sid)
    assert len(sigs) == 1
    assert sigs[0].error == "blocked: kill switch active"
    assert sigs[0].order_id is None


async def test_cadence_throttles_re_runs(db_pool: Any) -> None:
    await _make_strategy(
        "def on_bar(c): c.buy(c.qty)\n",
        cadence="1d",  # 24h — second tick within the test must be skipped
    )

    place_calls = 0

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_pos(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        nonlocal place_calls
        place_calls += 1
        return f"X{place_calls}"

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()
    await sch._tick()  # immediately after — must NOT fire again

    assert place_calls == 1


async def test_klines_failure_records_signal_and_does_not_crash(db_pool: Any) -> None:
    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n")

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        raise RuntimeError("opend down")

    async def fake_pos(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        raise AssertionError("should not be called when klines fail")

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()

    sigs = await repo.list_signals(strategy_id=sid)
    assert len(sigs) == 1
    assert "opend down" in (sigs[0].error or "")
    assert sigs[0].side == "ERROR"


# --- risk guards ----------------------------------------------------------


_TWO_BARS_UP = [
    _bar(datetime(2026, 1, 1), 100.0),
    _bar(datetime(2026, 1, 2), 110.0),
]


async def test_get_position_failure_skips_tick_with_error_signal(db_pool: Any) -> None:
    """A broken position query must NEVER be treated as position=0 — the
    strategy would double-buy. Record an error signal and skip the tick."""
    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n")

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return list(_TWO_BARS_UP)

    async def fake_pos(sym: str) -> int:
        raise RuntimeError("position query blew up")

    async def fake_place(sym: str, side: str, qty: int) -> str:
        raise AssertionError("must not place when get_position fails")

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()

    sigs = await repo.list_signals(strategy_id=sid)
    assert len(sigs) == 1
    assert "get_position" in (sigs[0].error or "")
    assert sigs[0].side == "ERROR"
    assert sigs[0].order_id is None


async def test_pyramiding_cap_blocks_additional_adds(db_pool: Any) -> None:
    """pyramiding_max=1: after one live BUY fills, further BUY intents are
    blocked until the position goes flat again (mirrors the backtester)."""
    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n")  # pyramiding_max=1

    placed: list[tuple[str, str, int]] = []
    position = 0

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return list(_TWO_BARS_UP)

    async def fake_pos(sym: str) -> int:
        return position

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append((sym, side, qty))
        return f"ORD-{len(placed)}"

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()
    position = 1  # the first BUY filled
    sch._last_fire.update(dict.fromkeys(sch._last_fire, float("-inf")))  # bypass cadence throttle for the second tick
    await sch._tick()

    assert len(placed) == 1  # second BUY must not reach place_order
    sigs = await repo.list_signals(strategy_id=sid)
    assert len(sigs) == 2
    blocked = [s for s in sigs if s.error and "pyramiding" in s.error]
    assert len(blocked) == 1
    assert blocked[0].order_id is None


async def test_pyramiding_counter_resets_when_flat(db_pool: Any) -> None:
    """Once the position is observed flat again, a new BUY is allowed."""
    await _make_strategy("def on_bar(c): c.buy(c.qty)\n")

    placed: list[str] = []
    positions = iter([0, 1, 0])  # buy -> holding (blocked) -> flat (buy again)

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return list(_TWO_BARS_UP)

    async def fake_pos(sym: str) -> int:
        return next(positions)

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append(side)
        return f"ORD-{len(placed)}"

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    for _ in range(3):
        await sch._tick()
        sch._last_fire.update(dict.fromkeys(sch._last_fire, float("-inf")))

    assert placed == ["BUY", "BUY"]  # tick 2 was blocked, tick 3 allowed


async def test_compile_failure_records_an_error_row_not_a_buy(db_pool: Any) -> None:
    sid = await _make_strategy("def on_bar(c)\n")

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return list(_TWO_BARS_UP)

    async def fake_pos(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        raise AssertionError("must not place when compile fails")

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()

    sigs = await repo.list_signals(strategy_id=sid)
    assert [(s.side, s.qty) for s in sigs] == [("ERROR", 0)]


async def test_pyramiding_count_survives_a_restart(db_pool: Any) -> None:
    """A fresh Scheduler (api restart) while holding must rebuild the adds
    count from algo_signals instead of starting again at zero."""
    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n")  # pyramiding_max=1
    await repo.append_signal(
        sid, datetime(2026, 1, 2), "BUY", 1, 110.0, "ORD-OLD", None,
    )

    placed: list[str] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return list(_TWO_BARS_UP)

    async def fake_pos(sym: str) -> int:
        return 1

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append(side)
        return "ORD-NEW"

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()

    assert placed == []
    newest = (await repo.list_signals(strategy_id=sid))[0]
    assert "pyramiding" in (newest.error or "")


async def test_pyramiding_rebuild_stops_at_the_last_flat_point(db_pool: Any) -> None:
    from app.schemas.algo import StrategyUpdate

    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n")
    await repo.update_strategy(sid, StrategyUpdate(pyramiding_max=2))
    history = [
        ("BUY", 1, "ORD-1"),
        ("BUY", 1, "ORD-2"),
        ("SELL", 2, "ORD-3"),
        ("BUY", 1, None),  # blocked/errored rows never became orders
        ("BUY", 1, "ORD-4"),
    ]
    for i, (side, qty, order_id) in enumerate(history):
        await repo.append_signal(
            sid, datetime(2026, 1, 1) + timedelta(minutes=i), side, qty, 100.0,
            order_id, None if order_id else "blocked: kill switch active",
        )

    placed: list[str] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return list(_TWO_BARS_UP)

    async def fake_pos(sym: str) -> int:
        return 1

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append(side)
        return "ORD-5"

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()

    assert placed == ["BUY"]  # one add since flat, cap is two


async def test_adds_since_flat_walks_back_from_the_live_position() -> None:
    from app.services.algo.scheduler import adds_since_flat

    # newest first
    assert adds_since_flat(2, [("BUY", 1), ("BUY", 1), ("SELL", 3), ("BUY", 3)]) == 2
    assert adds_since_flat(0, [("BUY", 1)]) == 0
    # position larger than the recorded history (manual buys): count them all
    assert adds_since_flat(10, [("BUY", 1), ("BUY", 1)]) == 2
    # a partial sell does not reset the count
    assert adds_since_flat(1, [("SELL", 1), ("BUY", 1), ("BUY", 1)]) == 2


async def test_daily_order_cap_blocks_after_limit(
    db_pool: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("ALGO_MAX_ORDERS_PER_DAY", "1")
    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n")

    placed: list[str] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return list(_TWO_BARS_UP)

    async def fake_pos(sym: str) -> int:
        return 0  # always flat, so pyramiding never blocks

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append(side)
        return f"ORD-{len(placed)}"

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()
    sch._last_fire.update(dict.fromkeys(sch._last_fire, float("-inf")))
    await sch._tick()

    assert len(placed) == 1
    sigs = await repo.list_signals(strategy_id=sid)
    blocked = [s for s in sigs if s.error and "order cap" in s.error]
    assert len(blocked) == 1
    assert blocked[0].order_id is None


async def test_market_closed_skips_fire(
    db_pool: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services.algo import scheduler as sched_mod

    monkeypatch.delenv("ALGO_MARKET_HOURS_BYPASS", raising=False)
    monkeypatch.setattr(sched_mod, "market_is_open", lambda symbol: False)

    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n")
    placed: list[str] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return list(_TWO_BARS_UP)

    async def fake_pos(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append(side)
        return "X"

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()

    assert placed == []
    assert await repo.list_signals(strategy_id=sid) == []  # quiet skip, no spam


async def test_a_daily_strategy_due_in_closed_hours_fires_at_the_open(
    db_pool: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services.algo import scheduler as sched_mod

    is_open = False
    monkeypatch.delenv("ALGO_MARKET_HOURS_BYPASS", raising=False)
    monkeypatch.setattr(sched_mod, "market_is_open", lambda symbol: is_open)
    await _make_strategy("def on_bar(c): c.buy(c.qty)\n", cadence="1d")
    placed: list[str] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return list(_TWO_BARS_UP)

    async def fake_pos(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append(side)
        return "X"

    sch = Scheduler(get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place)
    await sch._tick()
    assert placed == []
    is_open = True
    await sch._tick()
    assert placed == ["BUY"]


@pytest.mark.parametrize("working,expected", [(1, 0), (0, 1)])
async def test_an_unfilled_buy_is_not_bought_again(db_pool: Any, working: int, expected: int) -> None:
    await _make_strategy("def on_bar(c): c.buy(c.qty)\n")
    placed: list[str] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return list(_TWO_BARS_UP)

    async def fake_pos(sym: str) -> int:
        return 0

    async def fake_working(sym: str) -> int:
        return working

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append(side)
        return "X"

    sch = Scheduler(get_klines=fake_klines, get_position=fake_pos,
                    count_working_buys=fake_working, place_paper_order=fake_place)
    await sch._tick()
    assert len(placed) == expected


async def test_market_hours_bypass_env_overrides(
    db_pool: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services.algo import scheduler as sched_mod

    monkeypatch.setenv("ALGO_MARKET_HOURS_BYPASS", "1")
    monkeypatch.setattr(sched_mod, "market_is_open", lambda symbol: False)

    await _make_strategy("def on_bar(c): c.buy(c.qty)\n")
    placed: list[str] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return list(_TWO_BARS_UP)

    async def fake_pos(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append(side)
        return "X"

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_pos, place_paper_order=fake_place
    )
    await sch._tick()
    assert placed == ["BUY"]


async def test_market_is_open_sessions() -> None:
    """Pure session-window checks (UTC inputs; 2026-07-17 is a Friday)."""
    from datetime import timezone

    from app.services.algo.scheduler import market_is_open

    utc = timezone.utc
    # US: 15:00 UTC Friday = 11:00 EDT -> open; 20:30 UTC = 16:30 EDT -> closed.
    assert market_is_open("US.NVDA", datetime(2026, 7, 17, 15, 0, tzinfo=utc))
    assert not market_is_open("US.NVDA", datetime(2026, 7, 17, 20, 30, tzinfo=utc))
    # Saturday -> closed.
    assert not market_is_open("US.NVDA", datetime(2026, 7, 18, 15, 0, tzinfo=utc))
    # HK: 02:00 UTC = 10:00 HKT -> open; 04:30 UTC = 12:30 HKT lunch -> closed.
    assert market_is_open("HK.00700", datetime(2026, 7, 17, 2, 0, tzinfo=utc))
    assert not market_is_open("HK.00700", datetime(2026, 7, 17, 4, 30, tzinfo=utc))
    # Unknown market prefix: never block.
    assert market_is_open("XX.UNKNOWN", datetime(2026, 7, 18, 15, 0, tzinfo=utc))


async def test_bare_sell_flattens_live_position_like_the_backtester(db_pool: Any) -> None:
    """Backtester parity: ``c.sell()`` exits the whole position and an
    explicit qty is capped at what is held. The live path used to resolve a
    bare sell to the entry-sizing default (1 share) and stay exposed."""
    sid = await _make_strategy("def on_bar(c): c.sell()\n")
    placed: list[tuple[str, str, int]] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 90.0)]

    async def fake_position(sym: str) -> int:
        return 10

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append((sym, side, qty))
        return "ORD-S"

    sch = Scheduler(get_klines=fake_klines, get_position=fake_position, place_paper_order=fake_place)
    await sch._tick()
    assert placed == [("US.NVDA", "SELL", 10)]
    sigs = await repo.list_signals(strategy_id=sid)
    assert len(sigs) == 1 and sigs[0].qty == 10


async def test_runaway_strategy_is_killed_and_the_tick_survives(db_pool: Any) -> None:
    sid = await _make_strategy("def on_bar(c):\n    while True:\n        pass\n")
    placed: list[tuple[str, str, int]] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_position(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append((sym, side, qty))
        return "ORD-X"

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_position,
        place_paper_order=fake_place, strategy_timeout_sec=3,
    )
    await sch._tick()
    assert placed == []
    sigs = await repo.list_signals(strategy_id=sid)
    assert len(sigs) == 1
    assert "exceeded" in (sigs[0].error or "")


async def test_sell_while_flat_places_nothing(db_pool: Any) -> None:
    sid = await _make_strategy("def on_bar(c): c.sell(3)\n")
    placed: list[tuple[str, str, int]] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 90.0)]

    async def fake_position(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append((sym, side, qty))
        return "ORD-X"

    sch = Scheduler(get_klines=fake_klines, get_position=fake_position, place_paper_order=fake_place)
    await sch._tick()
    assert placed == []
    sigs = await repo.list_signals(strategy_id=sid)
    assert len(sigs) == 1
    assert sigs[0].order_id is None
    assert "no position" in (sigs[0].error or "")


async def test_account_summary_is_requested_in_the_symbol_currency(db_pool: Any) -> None:
    """Sizing off totals converted into the display currency (MYR) against a
    USD price oversizes several-fold, so the summary is asked for per symbol."""
    await _make_strategy("def on_bar(c): c.buy(c.qty)\n")
    asked: list[str] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_position(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        return "ORD-1"

    async def fake_summary(sym: str) -> Any:
        asked.append(sym)
        return {"cash": 5_000.0, "total_assets": 5_000.0, "currency": "USD"}

    sch = Scheduler(
        get_klines=fake_klines, get_position=fake_position,
        place_paper_order=fake_place, get_account_summary=fake_summary,
    )
    await sch._tick()
    assert asked == ["US.NVDA"]


# --- SIMULATE invariant ---------------------------------------------------


async def test_place_bridge_hardwires_simulate_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Invariant: the scheduler's only order path (main._make_opend_bridges'
    place_paper_order) must always call the adapter with trd_env=SIMULATE,
    regardless of inputs. The scheduler itself has no trd_env parameter, so
    this bridge is the single seam where live trading could leak in."""
    from app import main as main_mod
    from app.schemas.trade import PlaceOrderResult

    captured: list[dict] = []

    class FakeAdapter:
        def place_order(self, **kwargs: Any) -> PlaceOrderResult:
            captured.append(kwargs)
            return PlaceOrderResult(
                order_id="ORD-SIM",
                code=kwargs["code"],
                side=kwargs["side"],
                qty=kwargs["qty"],
                price=0.0,
                status="SUBMITTED",
                trd_env=kwargs["trd_env"],
                acc_id="1",
            )

    monkeypatch.setattr(main_mod, "_build_adapter", lambda *a, **k: FakeAdapter())
    _, _, _, _, place = main_mod._make_opend_bridges()
    await place("US.NVDA", "BUY", 1)
    await place("HK.00700", "SELL", 3)

    assert captured
    assert all(call["trd_env"] == "SIMULATE" for call in captured)


async def test_scheduler_module_source_never_mentions_the_live_env() -> None:
    """Grep-proof guard: scheduler.py must not contain the live trd_env
    token at all. If someone threads it in, this fails before review."""
    import inspect

    from app.services.algo import scheduler as sched_mod

    assert "REAL" not in inspect.getsource(sched_mod)


@pytest.mark.parametrize("cadence, ktype", [("5m", "5m"), ("1h", "60m"), ("1d", "1d")])
async def test_tick_reads_bars_at_the_strategy_cadence(db_pool: Any, cadence: str, ktype: str) -> None:
    # Daily bars for a 5m strategy re-ran on_bar on the same half-formed daily
    # bar every 5 minutes, so one true condition fired all day.
    await _make_strategy("def on_bar(c): c.hold()\n", cadence=cadence)
    asked: list[str] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        asked.append(ktype)
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_position(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        return "ORD-1"

    sch = Scheduler(get_klines=fake_klines, get_position=fake_position, place_paper_order=fake_place)
    await sch._tick()
    assert asked == [ktype]


async def test_sizing_to_zero_shares_buys_nothing_and_says_why(db_pool: Any) -> None:
    # fixed_cash $50 at $110 is 0 shares; the tick used to buy 1 anyway, which
    # the backtest never does.
    from app.schemas.algo import StrategyUpdate

    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n")
    await repo.update_strategy(sid, StrategyUpdate(sizing_mode="fixed_cash", sizing_value=50))
    placed: list[int] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_position(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append(qty)
        return "ORD-1"

    sch = Scheduler(get_klines=fake_klines, get_position=fake_position, place_paper_order=fake_place)
    await sch._tick()
    assert placed == []
    sigs = await repo.list_signals(strategy_id=sid)
    assert len(sigs) == 1 and sigs[0].order_id is None
    assert "0 shares" in (sigs[0].error or "")


async def test_an_order_that_went_through_is_not_recorded_as_failed_when_saving_it_fails(
    db_pool: Any, monkeypatch: pytest.MonkeyPatch,
) -> None:
    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n")
    real_append = repo.append_signal

    async def flaky_append(*args: Any) -> Any:
        if args[5] is not None:  # the row carrying the order id
            raise RuntimeError("db blip")
        return await real_append(*args)

    monkeypatch.setattr(repo, "append_signal", flaky_append)

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_position(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        return "ORD-1"

    sch = Scheduler(get_klines=fake_klines, get_position=fake_position, place_paper_order=fake_place)
    await sch._tick()
    sigs = await repo.list_signals(strategy_id=sid)
    assert not any("place_order" in (x.error or "") for x in sigs)
    # The placed order still counts against the pyramiding cap.
    assert sch._adds_since_flat[sid] == 1


async def test_a_restart_does_not_fire_again_inside_the_cadence(db_pool: Any) -> None:
    # The last-fire timers live in memory, so every api restart (each deploy)
    # fired every enabled strategy at once: a 1d strategy decided twice a day.
    from app.services.algo.scheduler import _now_naive_utc

    sid = await _make_strategy("def on_bar(c): c.buy(c.qty)\n", cadence="1d")
    await repo.append_signal(sid, _now_naive_utc(), "BUY", 1, 100.0, "ORD-0", None)
    fired: list[str] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        fired.append(sym)
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_position(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        return "ORD-1"

    sch = Scheduler(get_klines=fake_klines, get_position=fake_position, place_paper_order=fake_place)
    await sch._tick()
    assert fired == []


# --- require approval ------------------------------------------------------


async def _make_approval_strategy(code: str) -> str:
    from app.schemas.algo import StrategyUpdate

    sid = await _make_strategy(code)
    updated = await repo.update_strategy(sid, StrategyUpdate(require_approval=True))
    assert updated is not None and updated.require_approval is True
    return sid


async def _proposals(sid: str) -> list[Any]:
    async with repo.get_pool().acquire() as conn:
        return list(await conn.fetch(
            "SELECT * FROM order_proposals WHERE algo_strategy_id = $1 ORDER BY created_at", sid,
        ))


async def test_require_approval_defaults_off_and_round_trips(db_pool: Any) -> None:
    from app.schemas.algo import StrategyUpdate

    sid = await _make_strategy("def on_bar(c): c.hold()\n")
    s = await repo.get_strategy(sid)
    assert s is not None and s.require_approval is False
    s = await repo.update_strategy(sid, StrategyUpdate(require_approval=True))
    assert s is not None and s.require_approval is True


async def test_require_approval_queues_a_paper_market_proposal_instead_of_placing(db_pool: Any) -> None:
    sid = await _make_approval_strategy("def on_bar(c): c.buy(c.qty)\n")
    placed: list[tuple[str, str, int]] = []

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_position(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        placed.append((sym, side, qty))
        return "ORD-1"

    sch = Scheduler(get_klines=fake_klines, get_position=fake_position, place_paper_order=fake_place)
    await sch._tick()

    assert placed == []
    rows = await _proposals(sid)
    assert len(rows) == 1
    p = rows[0]
    assert (p["source"], p["trd_env"], p["order_type"], p["acc_id"]) == ("algo", "SIMULATE", "MARKET", None)
    assert (p["symbol"], p["side"], p["qty"], p["status"]) == ("US.NVDA", "BUY", 1, "pending")
    assert (p["time_in_force"], p["session"]) == ("DAY", "RTH")
    assert "t" in (p["rationale"] or "")
    sigs = await repo.list_signals(strategy_id=sid)
    assert len(sigs) == 1
    assert sigs[0].order_id is None
    assert sigs[0].error == "queued for approval"


async def test_a_pending_proposal_is_not_queued_twice(db_pool: Any) -> None:
    sid = await _make_approval_strategy("def on_bar(c): c.buy(c.qty)\n")

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_position(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        raise AssertionError("must not place")

    sch = Scheduler(get_klines=fake_klines, get_position=fake_position, place_paper_order=fake_place)
    s = await repo.get_strategy(sid)
    assert s is not None
    await sch._fire(s, kill_active=False)
    await sch._fire(s, kill_active=False)

    assert len(await _proposals(sid)) == 1
    assert len(await repo.list_signals(strategy_id=sid)) == 1


async def test_kill_switch_still_blocks_a_queued_signal(db_pool: Any) -> None:
    sid = await _make_approval_strategy("def on_bar(c): c.buy(c.qty)\n")

    async def fake_klines(sym: str, num: int, ktype: str = "1d") -> list[Any]:
        return [_bar(datetime(2026, 1, 1), 100.0), _bar(datetime(2026, 1, 2), 110.0)]

    async def fake_position(sym: str) -> int:
        return 0

    async def fake_place(sym: str, side: str, qty: int) -> str:
        raise AssertionError("must not place")

    sch = Scheduler(get_klines=fake_klines, get_position=fake_position, place_paper_order=fake_place)
    s = await repo.get_strategy(sid)
    assert s is not None
    await sch._fire(s, kill_active=True)
    assert await _proposals(sid) == []
