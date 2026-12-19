import httpx
import pytest

from app.services.agents.runner_model import AgentUnavailable, RunnerChatModel, RunnerTurns


def test_debate_read_timeout_reports_inactivity(monkeypatch):
    model = RunnerChatModel(engine="codex", model_id="test", turns=RunnerTurns())
    monkeypatch.setattr(RunnerChatModel, "_base", lambda self: ("http://runner", {}))

    def silent(request):
        assert request.extensions["timeout"]["read"] == 600
        raise httpx.ReadTimeout("timed out")

    with model._http() as client:
        model._client = httpx.Client(transport=httpx.MockTransport(silent), timeout=client.timeout)
        with model._client, pytest.raises(AgentUnavailable, match="10 minutes"):
            model.invoke("request")


def test_a_late_pause_after_cancellation_releases_its_slot(monkeypatch):
    model = RunnerChatModel(engine="codex", model_id="test", turns=RunnerTurns())
    monkeypatch.setattr(RunnerChatModel, "_base", lambda self: ("http://runner", {}))
    deleted = []

    def respond(request):
        if request.method == "DELETE":
            deleted.append(request.url.path)
            return httpx.Response(200)
        # A synchronous analyst may still be in flight when its graph is cancelled.
        model.release()
        return httpx.Response(200, text=(
            '{"type":"tool-call","callId":"call","name":"read"}\n'
            '{"type":"paused","turnId":"late"}\n'
        ))

    model._client = httpx.Client(transport=httpx.MockTransport(respond))
    with model._client:
        model.invoke("request")
    assert deleted == ["/turns/late"]
