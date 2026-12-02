"""Shared asyncio signal handler for graceful container shutdown (SIGTERM/SIGINT)."""
from __future__ import annotations

import asyncio
import signal
from collections.abc import Awaitable, Callable


async def run_with_graceful_shutdown(coro_fn: Callable[[], Awaitable[None]]) -> None:
    """Run an entrypoint coroutine and cancel it cleanly on SIGTERM or SIGINT."""
    loop = asyncio.get_running_loop()
    task = asyncio.create_task(coro_fn())

    def _cancel() -> None:
        if not task.done():
            task.cancel()

    def _signal_fallback(*_args) -> None:  # noqa: ANN002
        try:
            loop.call_soon_threadsafe(_cancel)
        except RuntimeError:
            pass

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, _cancel)
        except (NotImplementedError, RuntimeError, ValueError):
            try:
                signal.signal(sig, _signal_fallback)
            except (ValueError, RuntimeError, OSError):
                pass

    try:
        (result,) = await asyncio.gather(task, return_exceptions=True)
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    if isinstance(result, BaseException) and not isinstance(result, asyncio.CancelledError):
        raise result
