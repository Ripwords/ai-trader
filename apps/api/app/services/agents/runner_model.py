"""A Claude Code or Codex turn, presented to LangChain as a chat model.

The runner (apps/runner) drives the engine and relays its tool calls: each
call pauses the turn and comes back here as an ``AIMessage`` with
``tool_calls``. LangGraph's tool node runs the tool as it would for any
provider and calls the model again with the ``ToolMessage`` results, which
resume the paused turn instead of starting a new one. A turn whose results
arrive after it is gone (a restart, a checkpoint resume) starts over with the
conversation so far, written out as text.

The engines run on the owner's Claude or ChatGPT plan, so their tokens are
reported with ``billing: plan`` and never priced.
"""

from __future__ import annotations

import json
import threading
from collections.abc import Iterator, Sequence
from typing import Any

import httpx
from langchain_core.callbacks import CallbackManagerForLLMRun
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import (
    AIMessage,
    BaseMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
)
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.utils.function_calling import convert_to_openai_tool
from pydantic import ConfigDict, PrivateAttr

from app.settings import get_settings

# Tool output kept per call when earlier turns are written out as text.
_HISTORY_TOOL_CHARS = 2_000
# A runner segment emits only turn events. Tool execution happens between segments.
_DEBATE_IDLE_SECONDS = 10 * 60


class AgentUnavailable(RuntimeError):
    """The engine could not take the turn: plan limit, signed out, runner down.

    The run stops and can be resumed later on the same agents."""


class RunnerTurns:
    """Turns paused on a tool call, shared by every copy ``bind_tools`` makes,
    keyed by the call ids the engine is waiting on."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._by_call: dict[str, str] = {}
        self._released = False

    def remember(self, turn_id: str, call_ids: Sequence[str]) -> bool:
        with self._lock:
            if self._released:
                return False
            for call_id in call_ids:
                self._by_call[call_id] = turn_id
            return True

    def take(self, call_ids: Sequence[str]) -> str | None:
        """The turn waiting on exactly these calls, forgotten once taken."""
        with self._lock:
            turns = {self._by_call.get(c) for c in call_ids}
            if len(turns) != 1 or None in turns:
                return None
            for c in call_ids:
                self._by_call.pop(c, None)
            return turns.pop()

    def drain(self) -> list[str]:
        with self._lock:
            self._released = True
            turns = sorted(set(self._by_call.values()))
            self._by_call.clear()
            return turns


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            p if isinstance(p, str) else str(p.get("text", "")) if isinstance(p, dict) else ""
            for p in content
        )
    return str(content)


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else f"{text[:limit]}… [{len(text) - limit} more characters]"


def _render(message: BaseMessage) -> str:
    if isinstance(message, HumanMessage):
        return f"User: {_text(message.content)}"
    if isinstance(message, AIMessage):
        parts = [_text(message.content)] if _text(message.content) else []
        parts += [f"[called {c['name']}({json.dumps(c.get('args', {}))})]" for c in message.tool_calls]
        return "Assistant: " + "\n".join(parts)
    if isinstance(message, ToolMessage):
        return f"[{message.name or 'tool'} returned: {_clip(_text(message.content), _HISTORY_TOOL_CHARS)}]"
    return _text(message.content)


def render_prompt(messages: Sequence[BaseMessage]) -> tuple[str, str]:
    """``(system, transcript)`` for a fresh turn."""
    system = "\n\n".join(_text(m.content) for m in messages if isinstance(m, SystemMessage))
    rest = [m for m in messages if not isinstance(m, SystemMessage)]
    last_human = max((i for i, m in enumerate(rest) if isinstance(m, HumanMessage)), default=-1)
    earlier = [_render(m) for m in rest[: max(last_human, 0)]]
    after = [_render(m) for m in rest[last_human + 1 :]]
    parts: list[str] = []
    if earlier:
        parts.append("<earlier_conversation>\n" + "\n\n".join(earlier) + "\n</earlier_conversation>")
    if last_human >= 0:
        parts.append(_text(rest[last_human].content))
    if after:
        parts.append(
            "<progress_this_turn>\nYou already did this for the current request:\n\n"
            + "\n\n".join(after)
            + "\n</progress_this_turn>\nContinue from there."
        )
    return system, "\n\n".join(parts)


class RunnerChatModel(BaseChatModel):
    """One debate role on Claude Code or Codex."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    engine: str
    model_id: str
    effort: str | None = None
    instructions: str = ""
    web_search: bool = False
    tools: list[dict[str, Any]] = []
    turns: RunnerTurns
    _client: httpx.Client | None = PrivateAttr(default=None)

    @property
    def _llm_type(self) -> str:
        return f"runner-{self.engine}"

    @property
    def _identifying_params(self) -> dict[str, Any]:
        return {"engine": self.engine, "model": self.model_id}

    def bind_tools(self, tools: Sequence[Any], **kwargs: Any) -> RunnerChatModel:  # type: ignore[override]
        specs = []
        for t in tools:
            fn = convert_to_openai_tool(t)["function"]
            specs.append({
                "name": fn["name"],
                "description": fn.get("description", ""),
                "inputSchema": fn.get("parameters", {"type": "object", "properties": {}}),
            })
        return self.model_copy(update={"tools": specs})

    def _http(self) -> httpx.Client:
        if self._client is None:
            self._client = httpx.Client(timeout=httpx.Timeout(_DEBATE_IDLE_SECONDS, connect=10))
        return self._client

    def _base(self) -> tuple[str, dict[str, str]]:
        settings = get_settings()
        if not settings.RUNNER_URL or not settings.RUNNER_SECRET:
            raise AgentUnavailable(
                "The agent runner is not configured. Set RUNNER_SECRET in .env and start the runner service."
            )
        return settings.RUNNER_URL.rstrip("/"), {
            "authorization": f"Bearer {settings.RUNNER_SECRET}",
            "x-turn-class": "debate",
        }

    def _events(self, method: str, path: str, body: dict[str, Any]) -> Iterator[dict[str, Any]]:
        url, headers = self._base()
        try:
            with self._http().stream(method, f"{url}{path}", json=body, headers=headers) as res:
                if res.status_code == 404 and path.endswith("/results"):
                    raise LookupError("turn gone")
                if res.status_code >= 400:
                    res.read()
                    raise RuntimeError(f"Agent runner {res.status_code}: {res.text[:300]}")
                for line in res.iter_lines():
                    if line.strip():
                        yield json.loads(line)
        except httpx.ReadTimeout as e:
            raise AgentUnavailable("No event from the debate model for 10 minutes.") from e
        except httpx.TransportError as e:
            raise AgentUnavailable(f"The agent runner is unreachable: {e}") from e

    def _segment(self, messages: Sequence[BaseMessage]) -> Iterator[dict[str, Any]]:
        tail: list[ToolMessage] = []
        for m in reversed(messages):
            if not isinstance(m, ToolMessage):
                break
            tail.insert(0, m)
        turn_id = self.turns.take([m.tool_call_id for m in tail]) if tail else None
        if turn_id:
            results = [
                {"callId": m.tool_call_id, "output": _text(m.content), "isError": m.status == "error"}
                for m in tail
            ]
            try:
                yield from self._events("POST", f"/turns/{turn_id}/results", {"results": results})
                return
            except LookupError:
                pass  # The turn expired; start over with the conversation so far.
        system, transcript = render_prompt(messages)
        system = "\n\n".join(s for s in (system, self.instructions.strip()) if s)
        yield from self._events("POST", "/turns", {
            "engine": self.engine,
            "model": self.model_id,
            "effort": self.effort,
            "system": system,
            "transcript": transcript,
            "tools": self.tools,
            "webSearch": self.web_search,
        })

    def _generate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: CallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> ChatResult:
        text: list[str] = []
        calls: list[dict[str, Any]] = []
        usage = {"input_tokens": 0, "output_tokens": 0}
        for ev in self._segment(messages):
            kind = ev.get("type")
            if kind == "text-delta":
                text.append(ev["delta"])
                if run_manager:
                    run_manager.on_llm_new_token(ev["delta"])
            elif kind == "tool-call":
                calls.append({"id": ev["callId"], "name": ev["name"], "args": ev.get("input") or {}, "type": "tool_call"})
            elif kind == "usage":
                usage = {"input_tokens": int(ev["inputTokens"]), "output_tokens": int(ev["outputTokens"])}
            elif kind == "paused":
                # A synchronous analyst may pause after its graph was cancelled.
                if not self.turns.remember(ev["turnId"], [c["id"] for c in calls]):
                    self._cancel_turns([ev["turnId"]])
                break
            elif kind == "finish":
                outcome = ev.get("outcome") or {}
                if outcome.get("kind") in ("limit", "signed-out"):
                    raise AgentUnavailable(outcome.get("message") or outcome["kind"])
                if outcome.get("kind") == "failed":
                    raise RuntimeError(outcome.get("message") or "the agent's turn failed")
                if ev.get("output") is not None and not "".join(text).strip():
                    text.append(json.dumps(ev["output"]))
                break
        usage_metadata = {**usage, "total_tokens": usage["input_tokens"] + usage["output_tokens"]}
        message = AIMessage(content="".join(text), tool_calls=calls, usage_metadata=usage_metadata)
        return ChatResult(
            generations=[ChatGeneration(message=message)],
            llm_output={"billing": "plan", "usage": dict(usage)},
        )

    def release(self) -> None:
        """Ends turns still paused on a tool call, freeing their debate slots."""
        self._cancel_turns(self.turns.drain())

    def _cancel_turns(self, turn_ids: Sequence[str]) -> None:
        if not turn_ids:
            return
        try:
            url, headers = self._base()
        except AgentUnavailable:
            return
        for turn_id in turn_ids:
            try:
                self._http().delete(f"{url}/turns/{turn_id}", headers=headers, timeout=5)
            except httpx.HTTPError:
                pass
