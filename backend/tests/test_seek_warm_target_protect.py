"""Finding 6: seek-warm must not cancel-and-restart an in-flight download of its
own destination just because no foreground reader has attached yet."""
import asyncio

import pytest

from apps.api.routers import _telegram_media as tm
from packages.core.settings import Settings
from packages.db.models import Base
from packages.db.session import engine
from packages.storage.telegram import TelegramStorage


def _settings(tmpdir: str) -> Settings:
    return Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_cache_dir=tmpdir,
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )


@pytest.mark.asyncio
async def test_seek_warm_keeps_inflight_download_of_own_target(tmp_path, monkeypatch):
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    store = TelegramStorage(_settings(str(tmp_path)))
    await store.ensure_bucket()
    manifest_key = "twitch/f6/seekprotect/index.m3u8"
    prefix = store.prefix_of(manifest_key)
    target_key = f"{prefix}/seg_00005.ts"

    async def _noop_download(*_a, **_k):
        return None

    monkeypatch.setattr(tm, "_download_key_to_cache", _noop_download)

    owner_done = asyncio.Event()

    async def _writer():
        try:
            await asyncio.sleep(5)
        except asyncio.CancelledError:
            owner_done.set()
            raise

    owner = asyncio.create_task(_writer())
    inflight = tm._InFlightSegment(
        key=target_key,
        partial_path=str(tmp_path / "seg_00005.partial"),
        cache_path=store.cache_path_for(target_key),
        store=store,
        settings=store.settings,
        expected_size=1024,
        has_bg_owner=True,
        owner_task=owner,
    )
    tm._INFLIGHT_SEGMENTS[target_key] = inflight
    tm._AHEAD_WARM_TASKS[prefix] = (5, owner)
    tm._PREFETCH_TASKS_BY_PREFIX[prefix] = [owner]
    try:
        await tm.warm_seek_cache(store, manifest_key, store.settings, 5, window=3)
        await asyncio.sleep(0)  # let any synchronous cancel propagate
        assert not owner.cancelled(), "seek-warm cancelled the writer of its own target"
        assert tm._INFLIGHT_SEGMENTS.get(target_key) is inflight
        assert not inflight.cleaned and not inflight.writer_done
    finally:
        owner.cancel()
        try:
            await owner
        except asyncio.CancelledError:
            pass
        tm._INFLIGHT_SEGMENTS.pop(target_key, None)
        tm._AHEAD_WARM_TASKS.pop(prefix, None)
        tm._PREFETCH_TASKS_BY_PREFIX.pop(prefix, None)
        for k in list(tm._SEEK_WARM_TASKS.keys()):
            if k.startswith(f"{prefix}:seek:"):
                t = tm._SEEK_WARM_TASKS.pop(k, None)
                if t:
                    t.cancel()
