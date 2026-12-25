"""Realized return vs SPY for a past agents decision.

:func:`compute_realized_return` fetches daily bars for the symbol and SPY via
the OpenD client and computes the alpha (symbol return minus benchmark
return) over ``horizon_days`` trading days from the trade date.
:func:`_classify_outcome` maps ``rating + alpha`` to
``correct | wrong | neutral``. The backtest harness is the only caller.
"""

from __future__ import annotations

import asyncio
import inspect
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Literal, Protocol

Outcome = Literal["correct", "wrong", "neutral"]


@dataclass
class RealizedReturn:
    realized_return: float
    benchmark_return: float
    alpha: float
    outcome: Outcome


class _OpenDLike(Protocol):
    """Subset of the async OpenD client this module relies on."""

    async def get_kline(
        self, ticker: str, ktype: str, num: int
    ) -> list[dict[str, Any]]: ...


def _classify_outcome(rating: str, alpha: float) -> Outcome:
    """Map ``rating + alpha`` to an outcome label.

    Precedence matters:
    * Small alpha (|alpha| < 0.5) is neutral, *except* for ``hold`` which is
      'correct' when the move was small (the trader called it right).
    * Bullish ratings (buy/strong-buy) with positive alpha → correct.
    * Bearish ratings (sell/reduce) with negative alpha → correct.
    * ``hold`` with |alpha| < 1.0 → correct (a slightly larger band, still
      a reasonable hold). Otherwise → wrong.
    """
    if abs(alpha) < 0.5:
        if rating == "hold":
            return "correct"
        return "neutral"
    if rating in ("strong-buy", "buy") and alpha > 0:
        return "correct"
    if rating in ("sell", "reduce") and alpha < 0:
        return "correct"
    if rating == "hold" and abs(alpha) < 1.0:
        return "correct"
    return "wrong"


def _bar_date(bar: dict[str, Any]) -> date | None:
    """Extract the bar's date as a :class:`date`.

    Test fixtures use ``time_key`` (the moomoo SDK's native field); the
    production :class:`Bar` pydantic model uses ``time`` (a datetime). We
    accept either — checking ``time_key`` first to keep existing tests
    deterministic — and tolerate date-only ISO strings, full ISO datetimes,
    and :class:`datetime` instances. Returns ``None`` for malformed bars so
    the caller can skip them rather than raise.
    """
    raw = bar.get("time_key", bar.get("time"))
    if raw is None:
        return None
    if isinstance(raw, datetime):
        return raw.date()
    if isinstance(raw, date):
        return raw
    text = str(raw).strip()
    if not text:
        return None
    try:
        return date.fromisoformat(text[:10])
    except ValueError:
        try:
            return datetime.fromisoformat(text).date()
        except ValueError:
            return None


# A first bar this long after the trade date is missing history, not a weekend
# or a holiday (the longest regular closure is about ten days).
_MAX_ENTRY_GAP_DAYS = 12


def _window(bars: list[dict], trade_date: date, horizon: int) -> tuple[dict, dict] | None:
    """The first bar on or after ``trade_date`` and the one ``horizon``
    trading days later, or None when the bars don't hold both."""
    dated = [(d, b) for b in bars if (d := _bar_date(b)) is not None]
    entry = next((i for i, (d, _) in enumerate(dated) if d >= trade_date), None)
    if entry is None or entry + horizon >= len(dated):
        return None
    if (dated[entry][0] - trade_date).days > _MAX_ENTRY_GAP_DAYS:
        return None
    return dated[entry][1], dated[entry + horizon][1]


def _bar_at_or_before(bars: list[dict], target: date) -> dict | None:
    """The last bar on or before ``target``: the benchmark may be closed on a
    day the symbol's own market traded."""
    found: dict | None = None
    for bar in bars:
        d = _bar_date(bar)
        if d is not None and d <= target:
            found = bar
    return found


async def _maybe_await_kline(
    opend: Any, symbol: str, *, ktype: str, num: int
) -> list[dict]:
    """Fetch ``num`` daily bars whether ``opend.get_kline`` is sync or async.

    The production :class:`OpendAdapter` is synchronous (it wraps the moomoo
    OpenQuoteContext, which is itself blocking). The toolkit was originally
    written against an async client; tests mock with :class:`AsyncMock`. We
    accommodate both shapes here so the return calculation works
    against either: an awaitable result is awaited, otherwise the bare
    return value is used. Sync calls are routed through
    :func:`asyncio.to_thread` so we don't block the event loop.

    Returns a list of bar dicts (``[{time_key, close, ...}, ...]``).
    Production OpendAdapter returns a :class:`KLineResponse`; if so, fall
    back to ``.bars`` and convert each :class:`Bar` model to a dict.
    """
    if inspect.iscoroutinefunction(getattr(opend, "get_kline", None)):
        result = await opend.get_kline(symbol, ktype=ktype, num=num)
    else:
        result = await asyncio.to_thread(
            opend.get_kline, symbol, ktype=ktype, num=num
        )
    # AsyncMock-backed tests usually surface a list directly. Production's
    # OpendAdapter wraps bars in a KLineResponse pydantic model with a
    # ``.bars`` attribute; coerce.
    if isinstance(result, list):
        return result
    bars = getattr(result, "bars", None)
    if bars is None:
        return []
    return [b.model_dump() if hasattr(b, "model_dump") else dict(b) for b in bars]


async def compute_realized_return(
    opend: _OpenDLike,
    symbol: str,
    trade_date: date,
    rating: str,
    horizon_days: int,
) -> RealizedReturn:
    """Alpha vs SPY from the first close on or after ``trade_date`` to the
    close ``horizon_days`` trading days later.

    SPY is measured between the same two dates. Raises :class:`ValueError`
    when the bars don't cover the window, including a horizon that has not
    passed yet; the backtest records the message as the pair's error.
    """
    today = date.today()
    days_since = max(0, (today - trade_date).days)
    num = max(horizon_days + 5, days_since + horizon_days + 10)

    sym_bars = await _maybe_await_kline(opend, symbol, ktype="K_DAY", num=num)
    spy_bars = await _maybe_await_kline(opend, "US.SPY", ktype="K_DAY", num=num)
    if not sym_bars or not spy_bars:
        raise ValueError(f"insufficient bars to compute return for {symbol}")

    window = _window(sym_bars, trade_date, horizon_days)
    spy_entry = spy_exit = None
    if window:
        sym_entry, sym_exit = window
        entry_date, exit_date = _bar_date(sym_entry), _bar_date(sym_exit)
        assert entry_date is not None and exit_date is not None
        spy_entry = _bar_at_or_before(spy_bars, entry_date)
        spy_exit = _bar_at_or_before(spy_bars, exit_date)
    if window is None or spy_entry is None or spy_exit is None:
        raise ValueError(
            f"insufficient history for trade_date {trade_date.isoformat()} "
            f"+ {horizon_days} trading days for {symbol}"
        )
    sym_ret = (sym_exit["close"] / sym_entry["close"] - 1) * 100
    spy_ret = (spy_exit["close"] / spy_entry["close"] - 1) * 100
    alpha = sym_ret - spy_ret
    return RealizedReturn(
        realized_return=round(sym_ret, 4),
        benchmark_return=round(spy_ret, 4),
        alpha=round(alpha, 4),
        outcome=_classify_outcome(rating, alpha),
    )
