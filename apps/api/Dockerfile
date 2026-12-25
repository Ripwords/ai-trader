FROM python:3.12-slim AS base
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app

FROM base AS dependencies
RUN pip install --no-cache-dir uv==0.11.19
COPY pyproject.toml uv.lock ./
# The pinned TradingAgents graph doesn't use its standalone UIs or Backtrader.
RUN --mount=type=cache,target=/root/.cache/uv \
    uv export --frozen --no-dev --prune chainlit --prune textual --prune fire \
        --prune backtrader -o requirements.txt > /dev/null && \
    uv venv && uv pip sync --require-hashes --link-mode=copy requirements.txt

# Cache bytecode for startup dependencies without rebuilding them on app edits.
RUN --network=none \
    env -u PYTHONDONTWRITEBYTECODE LITELLM_LOCAL_MODEL_COST_MAP=True \
    .venv/bin/python -c "import uvicorn, fastapi, asyncpg, langgraph.checkpoint.postgres.aio, tradingagents"

FROM base
COPY --from=dependencies /app/.venv ./.venv

# RSA key shared with OpenD's encrypted trade channel. Local-only image; key
# never leaves dev. The host OpenD must read the same file (-rsa_pri_key_path).
COPY secrets ./secrets
COPY app ./app

EXPOSE 8000
# Start from the venv built above, not `uv run`: `uv run` re-checks the lock on
# every boot and, when it decides the lock is stale, re-resolves against PyPI,
# so a package disappearing from the index stops the container from starting.
CMD ["/app/.venv/bin/uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
