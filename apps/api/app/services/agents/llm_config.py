"""The debate's models, as chosen in the web app's Settings.

Web owns the provider table and the encrypted keys. Each run reads the chat
and quick roles, keys decrypted, over the bearer-guarded internal route, and
hands every key to its model object directly. Nothing is written to
``os.environ``, so two runs never see each other's credentials.
"""

from __future__ import annotations

import re
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Literal

import httpx
import tradingagents.llm as ta_llm
from langchain_core.language_models.chat_models import BaseChatModel
from pydantic import BaseModel, model_validator

from app.settings import get_settings

from .llm_timeouts import install_llm_timeout_patch

ProviderKind = Literal["anthropic", "openai", "google", "deepseek", "openrouter"]
PlanEngine = Literal["claude-code", "codex"]
PLAN_ENGINES: frozenset[str] = frozenset({"claude-code", "codex"})


class RoleModel(BaseModel):
    """One debate role's agent: an API provider, or Claude Code or Codex on a plan."""

    kind: ProviderKind | PlanEngine
    model_id: str
    # Null for the plan engines, which sign in on the runner.
    api_key: str | None = None
    # Null means the provider's default endpoint.
    base_url: str | None = None
    agent_id: str | None = None
    name: str | None = None
    effort: str | None = None
    instructions: str = ""
    web_search: bool = False

    @property
    def on_plan(self) -> bool:
        return self.kind in PLAN_ENGINES

    @model_validator(mode="after")
    def _api_roles_carry_a_key(self) -> RoleModel:
        if not self.on_plan and not self.api_key:
            raise ValueError(f"{self.kind} needs an API key")
        return self


class LlmRuntimeConfig(BaseModel):
    chat: RoleModel
    quick: RoleModel


class LlmNotConfigured(RuntimeError):
    """Web refused the models. The message is written for the owner."""


# Tests swap in an ``httpx.MockTransport``.
_transport: httpx.AsyncBaseTransport | None = None


@dataclass
class RunModels:
    """The models one run fetched, so it is priced at its own rates even when
    another run or a Settings change fetches different ones meanwhile."""

    chat: RoleModel | None = None
    quick: RoleModel | None = None
    # Runner-backed models built for this run, released when it ends.
    runner_models: list[Any] = field(default_factory=list)


_run_models: ContextVar[RunModels | None] = ContextVar("llm_run_models", default=None)


def track_run_models() -> RunModels:
    """Start recording the models fetched by this task and the tasks it spawns.

    The holder is mutable because the graph may be built in a child task,
    whose own ``ContextVar.set`` would not reach the caller.
    """
    holder = RunModels()
    _run_models.set(holder)
    return holder


# Refusals whose message tells the owner what to do.
_EXPLAINED = frozenset({"llm_key_unreadable", "daily_limit_reached"})


def _conflict_message(res: httpx.Response) -> str:
    """Web answers 409 when nothing is configured, when a stored key no longer
    decrypts and when the daily spending limit is reached; the last two carry
    their own instructions."""
    try:
        body = res.json()
    except ValueError:
        body = None
    if isinstance(body, dict):
        data = body.get("data")
        message = body.get("message")
        if isinstance(data, dict) and data.get("code") in _EXPLAINED and isinstance(message, str):
            return message
    return "No model provider is configured. Add one in Settings."


async def fetch_llm_config(run_id: str | None = None) -> LlmRuntimeConfig:
    """The run's two agents. With ``run_id``, web pins them on the run the
    first time, so a resume uses the agents the run started with."""
    settings = get_settings()
    async with httpx.AsyncClient(transport=_transport, timeout=15) as client:
        res = await client.get(
            f"{settings.WEB_INTERNAL_BASE_URL}/api/internal/llm-config",
            params={"run": run_id} if run_id else None,
            headers={"authorization": f"Bearer {settings.INTERNAL_BEARER}"},
        )
    if res.status_code == 409:
        raise LlmNotConfigured(_conflict_message(res))
    res.raise_for_status()
    config = LlmRuntimeConfig.model_validate(res.json())
    run_models = _run_models.get()
    if run_models is not None:
        run_models.chat = config.chat
        run_models.quick = config.quick
    return config


def release_run_models(run_models: RunModels) -> None:
    """End engine turns a finished or failed run left paused on a tool call."""
    for model in run_models.runner_models:
        try:
            model.release()
        except Exception:  # noqa: BLE001 - cleanup must not mask the run's outcome
            pass
    run_models.runner_models.clear()


# TradingAgents' ``init_chat_model`` registry key per kind. DeepSeek goes
# through litellm so ``deepseek_compat``'s thinking-mode patch applies;
# OpenRouter speaks the OpenAI API.
_TA_PROVIDER: dict[ProviderKind, ta_llm.LLMProvider] = {
    "anthropic": "anthropic",
    "openai": "openai",
    "google": "google_genai",
    "deepseek": "litellm",
    "openrouter": "openai",
}

# Kinds whose client exposes TradingAgents' unified reasoning knob.
_REASONING_KINDS: frozenset[ProviderKind] = frozenset({"anthropic", "openai", "google"})

_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"


def ta_provider(kind: ProviderKind | PlanEngine) -> ta_llm.LLMProvider:
    """TradingAgents' provider label. Only recorded on its config: both models
    are seeded directly, so a plan engine's label is never used to build one."""
    return _TA_PROVIDER.get(kind, "anthropic")  # type: ignore[arg-type]


def _without_version(url: str) -> str:
    """Web's SDKs take base URLs ending in the API version; LangChain's
    Anthropic and Google clients append their own."""
    return re.sub(r"/v1(beta)?/?$", "", url)


def build_role_model(
    role: RoleModel, *, reasoning_effort: str | None = None, **kwargs: Any
) -> BaseChatModel:
    """Construct the chat model for one role.

    Goes through ``tradingagents.llm``'s constructors, looked up at call time,
    so patches installed on them (timeouts, retries) apply here too.
    """
    if role.on_plan:
        from .runner_model import RunnerChatModel, RunnerTurns

        model = RunnerChatModel(
            engine=role.kind,
            model_id=role.model_id,
            effort=role.effort or reasoning_effort,
            instructions=role.instructions,
            web_search=role.web_search,
            turns=RunnerTurns(),
        )
        run_models = _run_models.get()
        if run_models is not None:
            run_models.runner_models.append(model)
        return model
    install_llm_timeout_patch()
    provider = _TA_PROVIDER[role.kind]  # type: ignore[index]
    if reasoning_effort and role.kind in _REASONING_KINDS:
        ta_llm._apply_reasoning(provider, reasoning_effort, kwargs)
    base_url = role.base_url

    if role.kind == "google":
        if base_url:
            kwargs["base_url"] = _without_version(base_url)
        return ta_llm.NormalizedChatGoogleGenerativeAI(model=role.model_id, api_key=role.api_key, **kwargs)

    if role.kind == "deepseek":
        # ChatLiteLLM sets ``api_key`` on the litellm module, shared by every
        # run; ``model_kwargs`` reaches each completion call instead.
        if base_url:
            kwargs["api_base"] = base_url
        return ta_llm.init_chat_model(
            f"deepseek/{role.model_id}",
            model_provider=provider,
            model_kwargs={"api_key": role.api_key},
            **kwargs,
        )

    if role.kind == "anthropic":
        if base_url:
            kwargs["base_url"] = _without_version(base_url)
    elif role.kind == "openrouter":
        kwargs["base_url"] = base_url or _OPENROUTER_BASE_URL
    elif base_url:
        kwargs["base_url"] = base_url
    return ta_llm.init_chat_model(role.model_id, model_provider=provider, api_key=role.api_key, **kwargs)
