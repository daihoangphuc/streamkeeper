"""Test unified worker entrypoint & in-process finalize queue."""
import asyncio

import pytest

from apps.worker.queue import finalize_queue


@pytest.mark.asyncio
async def test_finalize_queue_in_process():
    assert isinstance(finalize_queue, asyncio.Queue)
    assert finalize_queue.empty()
    await finalize_queue.put("test_session_id_123")
    assert finalize_queue.qsize() == 1
    item = await finalize_queue.get()
    assert item == "test_session_id_123"


@pytest.mark.asyncio
async def test_telegram_reconcile_loop_no_spin_on_local():
    from unittest.mock import AsyncMock, patch

    from apps.postprocess_worker.jobs import telegram_reconcile_loop
    from packages.core.settings import Settings

    settings = Settings(
        storage_backend="local",
        secret_key="my-test-secret-key-that-is-long-enough-for-sure",
    )
    mock_sleep = AsyncMock(side_effect=asyncio.CancelledError)
    with patch("apps.postprocess_worker.reconcile.get_settings", return_value=settings), \
         patch("apps.postprocess_worker.reconcile.asyncio.sleep", mock_sleep):

        try:
            await telegram_reconcile_loop()
        except asyncio.CancelledError:
            pass

        mock_sleep.assert_called_once_with(3600)
