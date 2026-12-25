"""Bar-walk backtester for sandboxed strategies."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

import pandas as pd

from app.schemas.algo import (
    BacktestResult,
    EquityPoint,
    Metrics,
    SizingMode,
    TradeRecord,
)
from app.schemas.quote import Bar
from app.services.algo.sandbox import compile_strategy

DEFAULT_INITIAL_CAPITAL = 100_000.0

# Backtests always walk daily bars. Sharpe is stated per year, which is what
# the go-live check's thresholds (web lib/algo-risk.ts) expect.
_BARS_PER_YEAR = 252


@dataclass
class _RunCtx:
    bars: pd.DataFrame
    position: int = 0
    qty: int = 1
    cash: float = 0.0
    account_value: float = 0.0
    allocation_pct: float = 0.0
    intent: tuple[str, int | None] | None = field(default=None, repr=False)

    def buy(self, qty: int | None = None) -> None:
        self.intent = ("BUY", int(qty) if qty is not None else None)

    def sell(self, qty: int | None = None) -> None:
        self.intent = ("SELL", int(qty) if qty is not None else None)

    def hold(self) -> None:
        self.intent = None

    def can_afford(self, qty: int) -> bool:
        if len(self.bars) == 0:
            return False
        last_close = float(self.bars["close"].iloc[-1])
        return int(qty) * last_close <= self.cash


def resolve_qty(
    *,
    mode: SizingMode,
    value: float,
    equity: float,
    fill_price: float,
) -> int:
    """How many shares to fill given the sizing mode and current equity.

    fixed_qty   — shares directly (floor of value)
    pct_equity  — value is a percentage 0..100 of current equity
    fixed_cash  — value is dollars to commit to this trade
    Returns 0 when there isn't enough capital to buy a single share.
    """
    if fill_price <= 0:
        return 0
    if mode == "fixed_qty":
        return max(0, math.floor(value))
    if mode == "pct_equity":
        cash_for_trade = max(0.0, equity) * (value / 100.0)
        return max(0, math.floor(cash_for_trade / fill_price))
    if mode == "fixed_cash":
        return max(0, math.floor(max(0.0, value) / fill_price))
    raise ValueError(f"unknown sizing mode: {mode}")


def _bars_to_df(bars: list[Bar]) -> pd.DataFrame:
    return pd.DataFrame(
        {
            "time": [b.time for b in bars],
            "open": [b.open for b in bars],
            "high": [b.high for b in bars],
            "low": [b.low for b in bars],
            "close": [b.close for b in bars],
            "volume": [b.volume for b in bars],
        }
    )


def run_backtest(
    code: str,
    bars: list[Bar],
    *,
    initial_capital: float = DEFAULT_INITIAL_CAPITAL,
    commission_bps: int = 10,
    slippage_bps: int = 5,
    sizing_mode: SizingMode = "fixed_qty",
    sizing_value: float = 1,
    pyramiding_max: int = 1,
) -> BacktestResult:
    """Walk `bars` forward, calling the user's on_bar at each step."""
    if len(bars) < 2:
        return BacktestResult(
            run_id="", status="error", error="need at least 2 bars to backtest",
        )
    try:
        on_bar = compile_strategy(code)
    except Exception as exc:  # noqa: BLE001
        return BacktestResult(run_id="", status="error", error=str(exc))

    df = _bars_to_df(bars)

    cash = float(initial_capital)
    position = 0
    avg_cost = 0.0  # includes buy slippage AND buy commission, prorated per share
    adds_since_flat = 0
    slip = slippage_bps / 10_000.0
    fee = commission_bps / 10_000.0

    equity_curve: list[EquityPoint] = []
    trades: list[TradeRecord] = []

    for i in range(len(bars) - 1):
        bars_so_far = df.iloc[: i + 1].reset_index(drop=True)
        # ctx.qty exposes a resolved default so strategies that pass it
        # explicitly — `c.buy(c.qty)` — still produce sane sizes under
        # pct_equity / fixed_cash modes. We use the current bar's close as
        # a fill_price proxy; the actual fill recomputes against next-bar open.
        close_now = bars[i].close
        equity_now = cash + position * close_now
        # 0 when the capital does not cover one share, as on a live tick.
        default_qty = resolve_qty(
            mode=sizing_mode, value=sizing_value,
            equity=equity_now, fill_price=close_now,
        )
        position_value = position * close_now
        allocation_pct = (
            (position_value / equity_now) * 100.0 if equity_now > 0 else 0.0
        )
        ctx = _RunCtx(
            bars=bars_so_far,
            position=position,
            qty=default_qty,
            cash=cash,
            account_value=equity_now,
            allocation_pct=allocation_pct,
        )
        try:
            on_bar(ctx)
        except Exception as exc:  # noqa: BLE001
            return BacktestResult(
                run_id="", status="error",
                error=f"strategy raised on bar {i}: {exc}",
            )

        # Mark bar i before applying the intent: the fill happens at bar
        # i+1's open, so bar i's equity point must not carry a position that
        # did not exist yet (that booked phantom P&L on every entry bar and
        # made equity_curve[0] differ from initial_capital).
        equity_curve.append(EquityPoint(
            t=bars[i].time,
            v=round(equity_now, 4),
        ))

        if ctx.intent is not None:
            side, explicit_qty = ctx.intent
            next_open = bars[i + 1].open
            fill_ts = bars[i + 1].time

            if side == "BUY":
                fill_price = next_open * (1 + slip)
                if adds_since_flat >= pyramiding_max:
                    pass  # rejected — already at pyramiding cap
                else:
                    qty = (
                        max(0, int(explicit_qty))
                        if explicit_qty is not None
                        else resolve_qty(
                            mode=sizing_mode,
                            value=sizing_value,
                            equity=equity_now,
                            fill_price=fill_price,
                        )
                    )
                    # An amount-sized order buys what the cash covers after
                    # slippage and commission; 100% of equity never fits
                    # otherwise. A share count the strategy chose is not cut.
                    if sizing_mode != "fixed_qty" and explicit_qty in (None, default_qty):
                        qty = min(qty, math.floor(cash / (fill_price * (1 + fee))))
                    if qty > 0:
                        gross = fill_price * qty
                        commission = gross * fee
                        if cash >= gross + commission:
                            new_cost = avg_cost * position + gross + commission
                            position += qty
                            avg_cost = new_cost / position
                            cash -= gross + commission
                            adds_since_flat += 1
                            trades.append(TradeRecord(
                                ts=fill_ts, side="BUY", qty=qty,
                                price=fill_price, pnl=0.0,
                            ))

            elif side == "SELL" and position > 0:
                fill_price = next_open * (1 - slip)
                # Bare c.sell() flattens the position. Sizing modes apply to entries only;
                # exits are full-or-explicit. Use c.sell(N) for a partial exit.
                qty = min(int(explicit_qty), position) if explicit_qty is not None else position
                if qty > 0:
                    gross = fill_price * qty
                    commission = gross * fee
                    pnl = (fill_price - avg_cost) * qty - commission
                    position -= qty
                    cash += gross - commission
                    if position == 0:
                        avg_cost = 0.0
                        adds_since_flat = 0
                    trades.append(TradeRecord(
                        ts=fill_ts, side="SELL", qty=qty,
                        price=fill_price, pnl=round(pnl, 4),
                    ))

    last_close = bars[-1].close
    equity_curve.append(EquityPoint(
        t=bars[-1].time,
        v=round(cash + position * last_close, 4),
    ))

    benchmark_curve = _build_benchmark_curve(bars, initial_capital)
    metrics = _compute_metrics(equity_curve, trades, benchmark_curve)

    return BacktestResult(
        run_id="", status="ok",
        equity_curve=equity_curve,
        benchmark_curve=benchmark_curve,
        price_bars=bars,
        trades=trades,
        metrics=metrics,
    )


def run_backtest_isolated(
    code: str,
    bars: list[Bar],
    *,
    timeout_sec: float | None = None,
    **kwargs: Any,
) -> BacktestResult:
    """`run_backtest` in a killable child process. A strategy that never
    returns comes back as an error result instead of wedging the api."""
    from app.services.algo.isolation import StrategyTimeout, backtest_timeout_sec, run_isolated

    limit = timeout_sec if timeout_sec is not None else backtest_timeout_sec()
    try:
        return run_isolated(run_backtest, code, bars, timeout_sec=limit, **kwargs)
    except StrategyTimeout as exc:
        return BacktestResult(run_id="", status="error", error=str(exc))
    except RuntimeError as exc:
        return BacktestResult(run_id="", status="error", error=str(exc))


def _build_benchmark_curve(bars: list[Bar], initial_capital: float) -> list[EquityPoint]:
    """Buy as many shares as possible with initial_capital at bar 0's close,
    mark to market each subsequent close. No costs applied — this is the
    idealised hold reference."""
    if not bars:
        return []
    close_0 = bars[0].close
    if close_0 <= 0:
        return []
    qty = math.floor(initial_capital / close_0)
    leftover = initial_capital - qty * close_0
    return [
        EquityPoint(t=bar.time, v=round(leftover + qty * bar.close, 4))
        for bar in bars
    ]


def _compute_metrics(
    equity_curve: list[EquityPoint],
    trades: list[TradeRecord],
    benchmark_curve: list[EquityPoint],
) -> Metrics:
    if not equity_curve:
        return Metrics(
            pnl=0.0, win_rate=0.0, max_dd=0.0, sharpe=0.0,
            fills=0, round_trips=0, wins=0, losses=0, benchmark_pnl=0.0,
        )
    pnl = equity_curve[-1].v - equity_curve[0].v

    peak = equity_curve[0].v
    max_dd = 0.0
    for p in equity_curve:
        if p.v > peak:
            peak = p.v
        dd = (peak - p.v) / peak if peak else 0.0
        if dd > max_dd:
            max_dd = dd

    closed = [t for t in trades if t.side == "SELL"]
    wins = sum(1 for t in closed if t.pnl > 0)
    losses = sum(1 for t in closed if t.pnl <= 0)
    round_trips = wins + losses
    win_rate = (wins / round_trips) if round_trips else 0.0

    rets = []
    for i in range(1, len(equity_curve)):
        prev, cur = equity_curve[i - 1].v, equity_curve[i].v
        if prev:
            rets.append((cur - prev) / prev)
    if len(rets) > 1:
        mean = sum(rets) / len(rets)
        var = sum((r - mean) ** 2 for r in rets) / (len(rets) - 1)
        std = math.sqrt(var)
        sharpe = (mean / std) * math.sqrt(_BARS_PER_YEAR) if std else 0.0
    else:
        sharpe = 0.0

    benchmark_pnl = (
        benchmark_curve[-1].v - benchmark_curve[0].v
        if benchmark_curve else 0.0
    )

    return Metrics(
        pnl=round(pnl, 4),
        win_rate=round(win_rate, 4),
        max_dd=round(max_dd, 4),
        sharpe=round(sharpe, 4),
        fills=len(trades),
        round_trips=round_trips,
        wins=wins,
        losses=losses,
        benchmark_pnl=round(benchmark_pnl, 4),
    )
