"""All four paused analyst turns may be needed to advance one graph step."""

import asyncio
from contextlib import asynccontextmanager
from typing import AsyncIterator

from . import llm_config

WAIT_SECONDS = 60 * 60


@asynccontextmanager
async def debate_slot(lock: asyncio.Lock, models: llm_config.RunModels) -> AsyncIterator[None]:
    try:
        async with asyncio.timeout(WAIT_SECONDS):
            await lock.acquire()
    except TimeoutError as exc:
        raise TimeoutError("Waited 60 minutes for another debate to finish. Please try again.") from exc

    try:
        yield
    finally:
        # A paused tool turn still holds a runner slot until released.
        llm_config.release_run_models(models)
        lock.release()
