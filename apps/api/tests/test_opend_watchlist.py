import pytest

from app.services.opend import OpendAdapter, OpendError


class FakeWatchlistCtx:
    def __init__(self, security_payload=None, modify_ret=0, fail=False):
        self._payload = security_payload or []
        self._modify_ret = modify_ret
        self._fail = fail
        self.modify_calls: list[tuple[str, list[str], str]] = []

    def get_user_security(self, group):
        if self._fail:
            return -1, "boom"
        import pandas as pd
        return 0, pd.DataFrame([row for row in self._payload if row.get("group") == group or group == "All"])

    def modify_user_security(self, group, op, codes):
        self.modify_calls.append((group, op, codes))
        if self._modify_ret != 0:
            return self._modify_ret, "modify failed"
        return 0, None

    def close(self):
        pass


_ctx: FakeWatchlistCtx | None = None


def _set(ctx):
    global _ctx
    _ctx = ctx


def test_list_watchlist_returns_items():
    _set(FakeWatchlistCtx(security_payload=[
        {"code": "US.NVDA", "name": "NVIDIA", "group": "All"},
        {"code": "HK.00700", "name": "Tencent", "group": "All"},
    ]))
    a = OpendAdapter(host="ignored", port=0, _ctx_factory=lambda: _ctx)
    items = a.list_watchlist(group="All")
    assert len(items) == 2
    assert items[0].code == "US.NVDA"


def test_add_watchlist_item_calls_modify():
    fake = FakeWatchlistCtx()
    _set(fake)
    a = OpendAdapter(host="ignored", port=0, _ctx_factory=lambda: _ctx)
    a.add_watchlist_item("US.AAPL", group="All")
    # SDK signature: (group, op, codes). Op is the enum from moomoo (or the
    # raw string when running tests without the SDK installed).
    assert len(fake.modify_calls) == 1
    group, op, codes = fake.modify_calls[0]
    assert (group, codes) == ("All", ["US.AAPL"])
    assert str(op) == "ADD" or op == "ADD"


def test_remove_watchlist_item_calls_modify():
    fake = FakeWatchlistCtx()
    _set(fake)
    a = OpendAdapter(host="ignored", port=0, _ctx_factory=lambda: _ctx)
    a.remove_watchlist_item("US.AAPL", group="All")
    assert len(fake.modify_calls) == 1
    group, op, codes = fake.modify_calls[0]
    assert (group, codes) == ("All", ["US.AAPL"])
    assert str(op) == "DEL" or op == "DEL"


def test_modify_raises_on_error():
    _set(FakeWatchlistCtx(modify_ret=-1))
    a = OpendAdapter(host="ignored", port=0, _ctx_factory=lambda: _ctx)
    with pytest.raises(OpendError):
        a.add_watchlist_item("US.AAPL", group="All")


class CountingCtx(FakeWatchlistCtx):
    """Counts list calls; `fail` can be flipped between calls."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.list_calls = 0

    def get_user_security(self, group):
        self.list_calls += 1
        if self._fail:
            return -1, "Get Watchlist Groups request failed due to high frequency. Maximum 10 times per 30 seconds."
        return super().get_user_security(group)


def _adapter(ctx, clock):
    return OpendAdapter(host="ignored", port=0, _ctx_factory=lambda: ctx, _now=lambda: clock[0])


def test_list_watchlist_reuses_a_recent_answer():
    ctx = CountingCtx(security_payload=[{"code": "US.NVDA", "name": "NVIDIA", "group": "All"}])
    clock = [1000.0]
    a = _adapter(ctx, clock)
    a.list_watchlist(group="All")
    clock[0] += 10
    assert [i.code for i in a.list_watchlist(group="All")] == ["US.NVDA"]
    assert ctx.list_calls == 1
    clock[0] += 10
    a.list_watchlist(group="All")
    assert ctx.list_calls == 2


def test_adding_or_removing_drops_the_saved_list():
    ctx = CountingCtx(security_payload=[{"code": "US.NVDA", "name": "NVIDIA", "group": "All"}])
    clock = [1000.0]
    a = _adapter(ctx, clock)
    a.list_watchlist(group="All")
    a.add_watchlist_item("US.AAPL", group="All")
    a.list_watchlist(group="All")
    assert ctx.list_calls == 2
    a.remove_watchlist_item("US.AAPL", group="All")
    a.list_watchlist(group="All")
    assert ctx.list_calls == 3


def test_a_refused_list_serves_the_last_good_one():
    ctx = CountingCtx(security_payload=[{"code": "US.NVDA", "name": "NVIDIA", "group": "All"}])
    clock = [1000.0]
    a = _adapter(ctx, clock)
    a.list_watchlist(group="All")
    ctx._fail = True
    clock[0] += 60
    assert [i.code for i in a.list_watchlist(group="All")] == ["US.NVDA"]


def test_a_refused_list_with_nothing_saved_still_raises():
    ctx = CountingCtx(fail=True)
    a = _adapter(ctx, [1000.0])
    with pytest.raises(OpendError):
        a.list_watchlist(group="All")
