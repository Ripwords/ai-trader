from __future__ import annotations

from datetime import date, timedelta
from decimal import Decimal, InvalidOperation

from app.services.agents.toolkit import _internal_get
from app.services.valuation.models import HistoryPeriod, Metrics, ValuationInput


def _dec(v) -> Decimal | None:
    if v is None:
        return None
    try:
        return Decimal(str(v))
    except (InvalidOperation, ValueError):
        return None


# About 80% of a trading year; fewer closes would average part of the year.
_MIN_CLOSES_PER_YEAR = 200


def _bar_day(bar: dict) -> str:
    return str(bar.get("time") or bar.get("date") or "")[:10]


def avg_close_by_period(
    daily_bars: list[dict], history: list[HistoryPeriod],
) -> dict[str, Decimal]:
    """Average close over the twelve months each fiscal year covers.

    Keyed by ``HistoryPeriod.period``. A year without a known end date, or
    with too few closes to average, is left out rather than priced on part of
    it or on a neighbouring year.
    """
    closes = [(_bar_day(b), _dec(b.get("close"))) for b in daily_bars]
    out: dict[str, Decimal] = {}
    for h in history:
        try:
            end = date.fromisoformat((h.period_end or "")[:10])
        except ValueError:
            continue
        first, last = (end - timedelta(days=364)).isoformat(), end.isoformat()
        year = [c for day, c in closes if c is not None and first <= day <= last]
        if len(year) >= _MIN_CLOSES_PER_YEAR:
            out[h.period] = sum(year, Decimal("0")) / len(year)
    return out


def _history(rows: list[dict]) -> list[HistoryPeriod]:
    return [
        HistoryPeriod(
            period=str(r.get("period") or ""),
            period_end=str(r["period_end"])[:10] if r.get("period_end") else None,
            revenue=_dec(r.get("revenue")),
            net_income=_dec(r.get("net_income")),
            fcf=_dec(r.get("fcf")),
            total_debt=_dec(r.get("total_debt")),
            cash=_dec(r.get("cash")),
            shareholders_equity=_dec(r.get("shareholders_equity")),
        )
        for r in rows
    ]


def _metrics(m: dict) -> Metrics:
    return Metrics(
        market_cap=_dec(m.get("market_cap")),
        pe_ratio=_dec(m.get("pe_ratio")),
        pb_ratio=_dec(m.get("pb_ratio")),
        ps_ratio=_dec(m.get("ps_ratio")),
        eps=_dec(m.get("eps")),
        free_cash_flow=_dec(m.get("free_cash_flow")),
        shares_outstanding=_dec(m.get("shares_outstanding")),
        beta=_dec(m.get("beta")),
    )


def to_valuation_input(symbol: str, payload: dict) -> ValuationInput:
    metrics = _metrics(payload.get("metrics") or {})
    history = _history(payload.get("history") or [])
    bars = payload.get("dailyBars") or []
    newest_close = _dec(bars[-1].get("close")) if bars else None
    current_price = newest_close if newest_close is not None else Decimal("0")
    price_date = _bar_day(bars[-1]) or None if newest_close is not None else None

    # Net debt is debt less cash; a cash-rich balance sheet is net cash and
    # adds to equity value. Missing figures count as zero, never as debt.
    latest = history[0] if history else None
    total_debt = (latest.total_debt if latest else None) or Decimal("0")
    cash = (latest.cash if latest else None) or Decimal("0")
    net_debt = total_debt - cash

    shares = metrics.shares_outstanding

    avg_price_by_period = avg_close_by_period(bars, history)

    # The web side converts the quote into the statements' currency when the
    # two differ (and says so); every per-share figure here is in that unit.
    raw_metrics = payload.get("metrics") or {}
    conversion = payload.get("price_conversion")
    currency = (
        conversion.get("to") if isinstance(conversion, dict) else None
    ) or raw_metrics.get("financial_currency") or raw_metrics.get("currency")
    price_note: str | None = None
    if isinstance(conversion, dict):
        price_note = (
            f"quote converted from {conversion.get('from')} to {conversion.get('to')} "
            f"at {conversion.get('rate')} so prices and fair value share the statements' currency"
        )
    elif payload.get("price_conversion_error"):
        price_note = f"{payload['price_conversion_error']}; fair value and price are in different currencies"

    # Trailing OCF − capex, a cross-check on fcf_base (Yahoo's levered FCF
    # can disagree in sign with the cash-flow statement).
    ttm = payload.get("ttm_cashflow")
    fcf_ttm = _dec(ttm.get("fcf")) if isinstance(ttm, dict) else None
    fcf_ttm_period = (
        f"TTM to {ttm.get('period_end')}"
        if fcf_ttm is not None and isinstance(ttm, dict) and ttm.get("period_end")
        else None
    )

    # The DCF projects OCF − capex (the history it grows from is OCF − capex),
    # so a positive trailing figure is the base. Yahoo's levered FCF is a
    # different measure (MSFT: 2.99B against 59.96B); it is only the fallback,
    # and a negative TTM keeps it so the regime guard can name the conflict.
    fcf_base = fcf_ttm if fcf_ttm is not None and fcf_ttm > 0 else metrics.free_cash_flow
    if fcf_base is None and history and history[0].fcf is not None:
        fcf_base = history[0].fcf

    return ValuationInput(
        symbol=symbol,
        current_price=current_price,
        price_date=price_date,
        fcf_base=fcf_base,
        net_debt=net_debt,
        shares_outstanding=shares,
        beta=metrics.beta,
        history=history,
        metrics=metrics,
        avg_price_by_period=avg_price_by_period or None,
        currency=str(currency) if currency else None,
        price_note=price_note,
        fcf_ttm=fcf_ttm,
        fcf_ttm_period=fcf_ttm_period,
        industry=str(raw_metrics["industry"]) if raw_metrics.get("industry") else None,
    )


async def fetch_valuation_input(symbol: str) -> ValuationInput:
    payload = await _internal_get("/api/internal/yahoo/valuation-inputs", {"symbol": symbol})
    return to_valuation_input(symbol, payload)
