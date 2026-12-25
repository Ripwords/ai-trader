from datetime import date

import pytest
from unittest.mock import patch

from app.services.agents.toolkit import (
    _bars_needed,
    _normalize_moomoo_symbol,
    build_toolkit,
)


def test_normalize_moomoo_symbol_adds_us_prefix_for_bare_ticker():
    """Analysts often emit bare US tickers (``SOFI``) because the prompt
    context doesn't push them toward moomoo's ``MARKET.CODE`` form. Without
    this normalizer, every get_stock_data call would die with
    ``ERROR. format of code SOFI is wrong``."""
    assert _normalize_moomoo_symbol("SOFI") == "US.SOFI"
    assert _normalize_moomoo_symbol("AAPL") == "US.AAPL"


def test_normalize_moomoo_symbol_preserves_existing_prefix():
    """Non-US tickers reach the toolkit pre-prefixed (``HK.00700``); the
    normalizer must NOT clobber them with a ``US.`` redirect."""
    assert _normalize_moomoo_symbol("US.NVDA") == "US.NVDA"
    assert _normalize_moomoo_symbol("HK.00700") == "HK.00700"
    assert _normalize_moomoo_symbol("SZ.000001") == "SZ.000001"


@pytest.mark.asyncio
async def test_get_indicators_accepts_comma_separated_string():
    """TradingAgents' analyst prompts call get_indicators with a
    comma-separated string of indicators (``"macd,rsi"``). Our shim must
    split + iterate, not pass the joined string to stockstats which would
    error with ``Invalid number of return arguments``."""
    class FakeOpend:
        async def get_kline(self, symbol, ktype, num):
            # 200 days of synthetic OHLCV; enough warmup for SMA / MACD.
            return [
                {"time": f"2026-01-{(i % 28) + 1:02d}",
                 "open": 100 + i * 0.1, "high": 101 + i * 0.1,
                 "low": 99 + i * 0.1, "close": 100 + i * 0.1,
                 "volume": 1_000_000}
                for i in range(200)
            ]

    toolkit = build_toolkit(opend_client=FakeOpend())
    result = await toolkit.get_indicators.ainvoke({
        "symbol": "AAPL",
        "indicator": "rsi,macd",
        "curr_date": "2026-05-10",
        "look_back_days": 60,
    })
    assert "RSI:" in result.upper()
    assert "MACD:" in result.upper()


@pytest.mark.asyncio
async def test_get_indicators_handles_multi_column_indicator():
    """``boll`` returns three columns (boll, boll_ub, boll_lb); the previous
    shim crashed with ``Invalid number of return arguments`` because it
    indexed the joined column name."""
    class FakeOpend:
        async def get_kline(self, symbol, ktype, num):
            return [
                {"time": f"2026-01-{(i % 28) + 1:02d}",
                 "open": 100.0, "high": 101.0, "low": 99.0,
                 "close": 100.0 + (i % 5) * 0.5, "volume": 1_000_000}
                for i in range(200)
            ]

    toolkit = build_toolkit(opend_client=FakeOpend())
    result = await toolkit.get_indicators.ainvoke({
        "symbol": "AAPL",
        "indicator": "boll",
        "curr_date": "2026-05-10",
        "look_back_days": 30,
    })
    # Should NOT contain a stockstats parse error; either a single-column
    # readout (newer stockstats versions return Series) or expanded multi-
    # column lines.
    assert "Invalid" not in result
    assert "BOLL" in result.upper() or "boll" in result.lower()


@pytest.mark.asyncio
async def test_get_stock_data_uses_yahoo_bars_for_non_moomoo_yahoo_ticker(monkeypatch):
    monkeypatch.setenv("WEB_INTERNAL_BASE_URL", "http://web:3000")
    monkeypatch.setenv("INTERNAL_BEARER", "secret")

    class FakeOpend:
        async def get_kline(self, symbol, ktype, num):
            raise AssertionError(f"moomoo should not be called for {symbol}")

    captured = {}

    async def fake_get(self, url, headers=None, params=None, timeout=None, **kwargs):
        captured["url"] = url
        captured["headers"] = headers
        captured["params"] = params

        class R:
            status_code = 200

            def raise_for_status(self):
                pass

            def json(self):
                return {
                    "symbol": "0097.KL",
                    "bars": [
                        {
                            "time": "2026-05-20",
                            "open": 3.1,
                            "high": 3.2,
                            "low": 3.0,
                            "close": 3.15,
                            "volume": 1000000,
                        }
                    ],
                }

        return R()

    with patch("httpx.AsyncClient.get", new=fake_get):
        toolkit = build_toolkit(opend_client=FakeOpend())
        result = await toolkit.get_stock_data.ainvoke({
            "symbol": "0097.KL",
            "start_date": "2026-05-01",
            "end_date": "2026-05-20",
        })

    assert captured["url"].endswith("/api/internal/yahoo/daily-bars")
    assert captured["headers"]["authorization"] == "Bearer secret"
    # The fetch depth now derives from the requested start date (was a
    # hard-coded 252) so the returned bars actually cover the range.
    assert captured["params"] == {
        "symbol": "0097.KL",
        "limit": _bars_needed(date(2026, 5, 1), date.today()),
    }
    assert "Daily bars for 0097.KL" in result
    assert "3.15" in result


@pytest.mark.asyncio
async def test_get_balance_sheet_calls_internal(monkeypatch):
    monkeypatch.setenv("WEB_INTERNAL_BASE_URL", "http://web:3000")
    monkeypatch.setenv("INTERNAL_BEARER", "secret")

    calls = []

    async def fake_get(self, url, headers=None, params=None, timeout=None, **kwargs):
        calls.append({"url": url, "headers": headers, "params": params})

        class R:
            status_code = 200

            def raise_for_status(self):
                pass

            def json(self):
                return {"symbol": "NVDA", "balance_sheet": {"total_assets": 100}}

        return R()

    with patch("httpx.AsyncClient.get", new=fake_get):
        toolkit = build_toolkit(opend_client=None)
        result = await toolkit.get_balance_sheet.ainvoke({"ticker": "NVDA"})
    assert "Balance Sheet for NVDA" in result
    assert "total_assets" in result
    # The tool now also fans out to /statement-history for the trend;
    # the snapshot call itself must be unchanged.
    snap = next(c for c in calls if c["url"].endswith("/api/internal/yahoo/balance-sheet"))
    assert snap["headers"]["authorization"] == "Bearer secret"
    assert snap["params"]["symbol"] == "NVDA"


@pytest.mark.asyncio
async def test_get_balance_sheet_handles_empty(monkeypatch):
    monkeypatch.setenv("WEB_INTERNAL_BASE_URL", "http://web:3000")
    monkeypatch.setenv("INTERNAL_BEARER", "secret")

    async def fake_get(self, url, headers=None, params=None, timeout=None, **kwargs):
        class R:
            status_code = 200

            def raise_for_status(self):
                pass

            def json(self):
                return {"symbol": "NVDA", "balance_sheet": None}

        return R()

    with patch("httpx.AsyncClient.get", new=fake_get):
        toolkit = build_toolkit(opend_client=None)
        result = await toolkit.get_balance_sheet.ainvoke({"ticker": "NVDA"})
    assert "No balance sheet" in result


@pytest.mark.asyncio
async def test_company_name_anchors_news_query_and_output(monkeypatch):
    """The "US.MU" → "Munich Re" bug: agents only ever saw the ticker. When
    the run carries a resolved company name, the news query and every tool
    output must name the company so the LLM (and the search provider) anchor
    on the right one."""
    monkeypatch.setenv("WEB_INTERNAL_BASE_URL", "http://web:3000")
    monkeypatch.setenv("INTERNAL_BEARER", "secret")

    captured = {}

    async def fake_get(self, url, headers=None, params=None, timeout=None, **kwargs):
        captured["url"] = url
        captured["params"] = params

        class R:
            status_code = 200

            def raise_for_status(self):
                pass

            def json(self):
                return {
                    "symbol": "US.MU",
                    "ticker": [{"title": "micron earnings", "url": "u1", "content": "c"}],
                    "macro": [{"title": "fed holds", "url": "u2", "content": "c"}],
                    "contextual": [{"title": "DRAM prices", "url": "u3", "content": "c"}],
                }

        return R()

    with patch("httpx.AsyncClient.get", new=fake_get):
        toolkit = build_toolkit(opend_client=None, company_name="Micron Technology, Inc.")
        result = await toolkit.get_news.ainvoke(
            {"ticker": "US.MU", "start_date": "2026-05-01", "end_date": "2026-05-10"}
        )

    assert captured["url"].endswith("/api/internal/news/contextual")
    assert "Micron Technology, Inc." in captured["params"]["company"]
    assert captured["params"]["symbol"] == "US.MU"
    assert "Micron Technology, Inc." in result
    assert "Macro" in result and "fed holds" in result


@pytest.mark.asyncio
async def test_get_news_without_company_name_is_unchanged(monkeypatch):
    """No resolved name (legacy/direct callers) → preserve old behaviour:
    query is the bare ticker, output labelled by ticker."""
    monkeypatch.setenv("WEB_INTERNAL_BASE_URL", "http://web:3000")
    monkeypatch.setenv("INTERNAL_BEARER", "secret")

    captured = {}

    async def fake_get(self, url, headers=None, params=None, timeout=None, **kwargs):
        captured["url"] = url
        captured["params"] = params

        class R:
            status_code = 200

            def raise_for_status(self):
                pass

            def json(self):
                return {
                    "symbol": "NVDA",
                    "ticker": [{"title": "x", "url": "u1", "content": "c"}],
                    "macro": [],
                    "contextual": [],
                }

        return R()

    with patch("httpx.AsyncClient.get", new=fake_get):
        toolkit = build_toolkit(opend_client=None)
        result = await toolkit.get_news.ainvoke(
            {"ticker": "NVDA", "start_date": "2026-05-01", "end_date": "2026-05-10"}
        )

    assert captured["url"].endswith("/api/internal/news/contextual")
    assert captured["params"]["symbol"] == "NVDA"
    assert "company" not in captured["params"] or not captured["params"]["company"]
    assert "News for NVDA" in result


@pytest.mark.asyncio
async def test_get_news_handles_search_failure(monkeypatch):
    monkeypatch.setenv("WEB_INTERNAL_BASE_URL", "http://web:3000")
    monkeypatch.setenv("INTERNAL_BEARER", "secret")

    async def fake_get(self, url, headers=None, params=None, timeout=None, **kwargs):
        class R:
            status_code = 200

            def raise_for_status(self):
                pass

            def json(self):
                return {"symbol": "NVDA", "ticker": [], "macro": [], "contextual": [], "error": "no key"}

        return R()

    with patch("httpx.AsyncClient.get", new=fake_get):
        toolkit = build_toolkit(opend_client=None)
        result = await toolkit.get_news.ainvoke({"ticker": "NVDA", "start_date": "2026-05-01", "end_date": "2026-05-10"})
    assert result == "News unavailable. Skipping news analysis."


@pytest.mark.asyncio
async def test_get_news_renders_partial_data_with_error_note(monkeypatch):
    """When the API returns some news sections alongside an error (partial
    failure), the tool must render the available sections AND append the
    partial-failure note — it must NOT fall back to the 'not configured'
    short-circuit."""
    monkeypatch.setenv("WEB_INTERNAL_BASE_URL", "http://web:3000")
    monkeypatch.setenv("INTERNAL_BEARER", "secret")

    async def fake_get(self, url, headers=None, params=None, timeout=None, **kwargs):
        class R:
            status_code = 200

            def raise_for_status(self):
                pass

            def json(self):
                return {
                    "symbol": "NVDA",
                    "ticker": [{"title": "nv earnings", "url": "u1", "content": "c"}],
                    "macro": [],
                    "contextual": [],
                    "error": "angle LLM failed",
                }

        return R()

    with patch("httpx.AsyncClient.get", new=fake_get):
        toolkit = build_toolkit(opend_client=None)
        result = await toolkit.get_news.ainvoke(
            {"ticker": "NVDA", "start_date": "2026-05-01", "end_date": "2026-05-10"}
        )

    assert "### Ticker" in result
    assert "nv earnings" in result
    assert "News for NVDA" in result
    assert "partially failed" in result and "angle LLM failed" in result
    assert "News unavailable" not in result


class _SyntheticOpend:
    async def get_kline(self, symbol, ktype, num):
        return [
            {"time": f"2026-01-{(i % 28) + 1:02d}",
             "open": 100 + i * 0.1, "high": 101 + i * 0.1,
             "low": 99 + i * 0.1, "close": 100 + i * 0.1,
             "volume": 1_000_000}
            for i in range(200)
        ]


@pytest.mark.asyncio
async def test_get_indicators_accepts_json_array_string():
    """Models sometimes send the list as its JSON text
    (``'["close_50_sma", "rsi"]'``). Splitting that on commas handed
    stockstats ``["close_50_sma"``, which raised and failed the whole run."""
    toolkit = build_toolkit(opend_client=_SyntheticOpend())
    result = await toolkit.get_indicators.ainvoke({
        "symbol": "AAPL",
        "indicator": '["close_50_sma", "rsi"]',
        "curr_date": "2026-05-10",
        "look_back_days": 60,
    })
    assert "CLOSE_50_SMA:" in result
    assert "RSI:" in result
    assert "unsupported" not in result


@pytest.mark.asyncio
async def test_get_indicators_reports_unparseable_name_instead_of_raising():
    """stockstats raises ``UserWarning`` for a name it cannot parse. One bad
    name from the model must come back as an ``unsupported`` line so the
    analyst can correct itself, with the other indicators still computed."""
    toolkit = build_toolkit(opend_client=_SyntheticOpend())
    result = await toolkit.get_indicators.ainvoke({
        "symbol": "AAPL",
        "indicator": ["not_a_real_indicator_name", "rsi"],
        "curr_date": "2026-05-10",
        "look_back_days": 60,
    })
    assert "NOT_A_REAL_INDICATOR_NAME: unsupported" in result
    assert "RSI:" in result


class _DailyBars:
    """``total`` weekday bars ending 2026-05-08, closes rising by one a day."""

    def __init__(self, total: int):
        from datetime import date, timedelta

        days, d = [], date(2026, 5, 8)
        while len(days) < total:
            if d.weekday() < 5:
                days.append(d)
            d -= timedelta(days=1)
        self.bars = [
            {"time": d.isoformat(), "open": i, "high": i + 1, "low": i - 1, "close": i, "volume": 1}
            for i, d in enumerate(reversed(days), start=10)
        ]
        self.asked: list[int] = []

    async def get_kline(self, symbol, ktype, num):
        self.asked.append(num)
        return self.bars[-num:]


async def _indicators(client, indicator: str, curr_date: str) -> str:
    return await build_toolkit(opend_client=client).get_indicators.ainvoke({
        "symbol": "AAPL", "indicator": indicator, "curr_date": curr_date, "look_back_days": 30})


@pytest.mark.asyncio
async def test_200_day_average_gets_200_days():
    client = _DailyBars(400)
    out = await _indicators(client, "close_200_sma", "2026-05-10")
    assert min(client.asked) >= 260
    # Closes run to 409; the last 200 average 309.5.
    assert "309.5" in out


@pytest.mark.asyncio
async def test_200_day_average_is_refused_on_a_short_history():
    out = await _indicators(_DailyBars(90), "close_200_sma,rsi", "2026-05-10")
    assert "CLOSE_200_SMA: insufficient history (90 bars, needs 200)" in out
    assert "RSI:" in out


@pytest.mark.asyncio
async def test_indicators_ignore_bars_after_the_analysis_date():
    out = await _indicators(_DailyBars(400), "close_10_ema", "2026-04-10")
    assert "last bar 2026-04-10" in out
