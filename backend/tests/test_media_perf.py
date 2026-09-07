"""Regression tests for the /media performance fixes.

Covers:
- stable (bucketed) presign URLs so browsers/Cloudflare can cache thumbnails,
- the Caddy forward_auth endpoint (/media/media-auth),
- the key-mirrored cache layout with path sanitisation,
- bot-api file paths resolving onto the shared volume (no HTTP double proxy),
- reserve-then-sleep pacing so getFile never queues behind upload pacing.
"""
import asyncio
import os
import time
import urllib.parse

import pytest
from fastapi.testclient import TestClient

from apps.api.main import app
from apps.api.routers._telegram_media import get_or_refresh_file_path
from packages.core.settings import Settings, get_settings
from packages.db.models import Base, TelegramObject
from packages.db.session import engine
from packages.storage.local import LocalStorage
from packages.storage.signing import URL_STABILITY_WINDOW_SECONDS, _bucketed_exp
from packages.storage.telegram import TelegramStorage
from packages.storage.telegram_client import TelegramClient

SECRET = "some_test_secret_key_that_is_long_enough_to_pass_validation"


def _tg_settings(tmpdir: str, **overrides) -> Settings:
    return Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_cache_dir=tmpdir,
        secret_key=SECRET,
        **overrides,
    )


# --------------------------------------------------------------------------
# Bucketed (stable) presign URLs
# --------------------------------------------------------------------------


def test_presign_is_byte_identical_within_window(tmpdir):
    store = TelegramStorage(_tg_settings(str(tmpdir)))
    key = "sessions/s1/index.m3u8"
    url1 = asyncio.run(store.presign_download(key))
    url2 = asyncio.run(store.presign_download(key))
    assert url1 == url2

    parsed = urllib.parse.urlparse(url1)
    query = urllib.parse.parse_qs(parsed.query)
    assert store.verify(key, query["exp"][0], query["sig"][0], False) is True


def test_presign_prefix_is_stable_within_window(tmpdir):
    store = TelegramStorage(_tg_settings(str(tmpdir)))
    key = "sessions/s1/index.m3u8"
    url1 = asyncio.run(store.presign_prefix(key))
    url2 = asyncio.run(store.presign_prefix(key))
    assert url1 == url2


def test_bucketed_exp_grants_at_least_ttl():
    now = 1_700_000_123
    exp = _bucketed_exp(3600, now=now)
    end_of_window = ((now // URL_STABILITY_WINDOW_SECONDS) + 1) * URL_STABILITY_WINDOW_SECONDS
    assert exp == end_of_window + 3600
    assert exp - now >= 3600
    assert exp - now <= 3600 + URL_STABILITY_WINDOW_SECONDS


# --------------------------------------------------------------------------
# Cache layout mirrors the storage key (Caddy file_server mapping)
# --------------------------------------------------------------------------


def test_cache_path_mirrors_storage_key(tmpdir):
    store = TelegramStorage(_tg_settings(str(tmpdir)))
    key = "sessions/abc/seg_00001.ts"
    assert store._get_cache_path(key) == os.path.join(str(tmpdir), "sessions", "abc", "seg_00001.ts")


@pytest.mark.parametrize("bad", ["../etc/passwd", "a//b.ts", "a/../b.ts", "", ".", "..", "a\\b.ts", "a\\..\\b.ts"])
def test_cache_path_rejects_unsafe_keys(tmpdir, bad):
    store = TelegramStorage(_tg_settings(str(tmpdir)))
    with pytest.raises(ValueError):
        store._get_cache_path(bad)


def test_cache_path_neutralises_leading_slash(tmpdir):
    # A leading "/" is stripped, so the path always stays inside the cache dir.
    store = TelegramStorage(_tg_settings(str(tmpdir)))
    assert store._get_cache_path("/abs/key.ts") == os.path.join(str(tmpdir), "abs", "key.ts")


# --------------------------------------------------------------------------
# /media-auth: forward_auth subrequest target
# --------------------------------------------------------------------------


@pytest.fixture
def client():
    return TestClient(app)


def _signed_media_url(store: LocalStorage, key: str) -> str:
    return asyncio.run(store.presign_prefix(key))


def test_media_auth_accepts_valid_signed_uri(client, monkeypatch):
    monkeypatch.setenv("STORAGE_BACKEND", "local")
    get_settings.cache_clear()
    try:
        store = LocalStorage(get_settings())
        key = "sessions/s1/index.m3u8"
        url = _signed_media_url(store, key)
        resp = client.get("/media/media-auth", headers={"X-Forwarded-Uri": f"/media/{key}?{url.split('?', 1)[1]}"})
        assert resp.status_code == 204
    finally:
        get_settings.cache_clear()


def test_media_auth_rejects_bad_signature(client, monkeypatch):
    monkeypatch.setenv("STORAGE_BACKEND", "local")
    get_settings.cache_clear()
    try:
        exp = str(int(time.time()) + 600)
        resp = client.get(
            "/media/media-auth",
            headers={"X-Forwarded-Uri": f"/media/sessions/s1/index.m3u8?exp={exp}&sig={'0' * 64}&p=1"},
        )
        assert resp.status_code == 403
    finally:
        get_settings.cache_clear()


def test_media_auth_rejects_missing_forwarded_uri(client):
    assert client.get("/media/media-auth").status_code == 403


def test_media_auth_accepts_edge_node_token(client, monkeypatch):
    monkeypatch.setenv("EDGE_NODE_AUTH_SECRET", "test-secret-12345")
    get_settings.cache_clear()
    try:
        resp = client.get(
            "/media/media-auth",
            headers={"X-Forwarded-Uri": "/media/sessions/s1/seg_00001.ts", "x-node-auth": "test-secret-12345"},
        )
        assert resp.status_code == 204
    finally:
        get_settings.cache_clear()


# --------------------------------------------------------------------------
# bot-api paths resolve onto the shared volume
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_or_refresh_file_path_maps_relative_to_volume(tmpdir):
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _tg_settings(str(tmpdir), telegram_bot_api_data_dir="/botapi-data")
    store = TelegramStorage(settings)

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
        await conn.run_sync(Base.metadata.create_all)

    from packages.db.session import session_scope

    async with session_scope() as session:
        session.add(
            TelegramObject(
                storage_key="sessions/s1/seg_00000.ts",
                file_id="fid-1",
                content_type="video/mp2t",
            )
        )

    responses = {"path": "documents/file_1.ts"}

    async def fake_get_file_path(file_id):
        # bot-api (TELEGRAM_LOCAL=true) hands out a path RELATIVE to its data dir.
        assert file_id == "fid-1"
        return responses["path"]

    store.client.get_file_path = fake_get_file_path

    async with session_scope() as session:
        from sqlalchemy import select

        obj = (
            await session.execute(select(TelegramObject).where(TelegramObject.storage_key == "sessions/s1/seg_00000.ts"))
        ).scalar_one()

    resolved = await get_or_refresh_file_path(obj, store.client, settings)
    assert resolved.replace("\\", "/") == "/botapi-data/documents/file_1.ts"

    # A pre-normalisation DB row (relative path cached) also maps on the way out.
    responses["path"] = "documents/file_2.ts"
    obj.file_path_cache = "documents/file_2.ts"
    obj.file_path_expires_at = None
    resolved2 = await get_or_refresh_file_path(obj, store.client, settings)
    assert resolved2.replace("\\", "/") == "/botapi-data/documents/file_2.ts"

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


# --------------------------------------------------------------------------
# Pacing: light calls must not queue behind an upload sleeping out its slot
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_light_calls_do_not_queue_behind_upload_pacing():
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        secret_key=SECRET,
        telegram_min_upload_interval=1.0,
        telegram_min_api_interval=0.01,
    )
    client = TelegramClient(settings)
    try:
        # First heavy call reserves a slot ~instantly; the second heavy call
        # sleeps out its full 1s interval. While it sleeps, a lightweight call
        # (getFile for video serving) must still proceed after its own tiny
        # interval instead of waiting for the upload's lock.
        await client._wait_for_rate_limit(is_heavy=True)
        heavy = asyncio.create_task(client._wait_for_rate_limit(is_heavy=True))
        await asyncio.sleep(0.02)

        start = asyncio.get_event_loop().time()
        await client._wait_for_rate_limit(is_heavy=False)
        elapsed = asyncio.get_event_loop().time() - start

        heavy.cancel()
        with pytest.raises(asyncio.CancelledError):
            await heavy
        assert elapsed < 0.5, f"getFile waited {elapsed:.2f}s behind an upload's pacing slot"
    finally:
        await client.close()
