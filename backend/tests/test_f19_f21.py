"""F19a/F21 regression tests: durable file_path persist + retrieved getFile race outcomes.

F21: _probe_get_file_parallel must retrieve EVERY task outcome (done losers included),
not just cancel pending ones - otherwise asyncio logs "Task exception was never
retrieved" storms and real getFile errors are masked.
F19a: the fire-and-forget file_path DB persist must retry transient SQLite lock
timeouts instead of dropping the path after a single 1s attempt.
Also pins the new telegram.get_file_path_resolved/failed duration instrumentation.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest

from apps.api.routers import _telegram_media as tm
from packages.core.settings import Settings
from packages.storage.telegram_client import (
    TelegramAPIError,
    TelegramClient,
    TelegramFileTooBigError,
)


def _settings(**overrides) -> Settings:
    return Settings(
        _env_file=None,
        env="development",
        database_url="sqlite+aiosqlite:///:memory:",
        secret_key="test-only-key",
        telegram_api_base="http://telegram-bot-api:8081",
        telegram_bot_token="test-token",
        telegram_chat_id="-100",
        telegram_bot_api_data_dir="/botapi-data",
        **overrides,
    )


def _api_error(status: int = 400) -> TelegramAPIError:
    resp = httpx.Response(status, request=httpx.Request("POST", "http://telegram-bot-api:8081"))
    return TelegramAPIError(
        resp,
        masked_url="http://telegram-bot-api:8081/bot[REDACTED]/getFile",
        description="Bad Request: wrong file_id or the file is temporarily unavailable",
        method="POST",
    )


def _obj(**kw):
    base = dict(
        id=uuid4(),
        file_id=f"fid-{uuid4().hex[:8]}",
        storage_key="",
        file_path_cache=None,
        file_path_expires_at=None,
        bot_id=None,
    )
    base.update(kw)
    return SimpleNamespace(**base)


async def _fake_get_file_path(file_id):
    return "documents/file_1.ts"


def _recorder():
    events = []
    logger = SimpleNamespace(
        info=lambda ev, **kw: events.append((ev, kw)),
        warning=lambda ev, **kw: events.append((ev, kw)),
        debug=lambda *a, **kw: None,
    )
    return logger, events


# ---------------------------------------------------------------------------
# F21: every race task outcome must be retrieved (no "never retrieved" storms)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_probe_retrieves_done_loser_exceptions(monkeypatch):
    client = TelegramClient(_settings(bot_tokens_pool=["tokA", "tokB"]))
    created: list[asyncio.Task] = []
    winner_box: list[asyncio.Task] = []
    real_create_task = asyncio.create_task
    real_wait = asyncio.wait

    def spy_create_task(coro, *a, **kw):
        task = real_create_task(coro, *a, **kw)
        created.append(task)
        return task

    async def fake_one(token, file_id, *, resolve_timeout=None):
        if token == "tokA":
            winner_box.append(asyncio.current_task())
            return token, "documents/file_9.ts", 123
        raise _api_error(400)

    async def ordered_wait(fs, **kw):
        done, pending = await real_wait(fs, **kw)
        # Winner processed FIRST -> the 400 loser is done-but-unread: exactly the
        # production race that leaked "Task exception was never retrieved".
        w = winner_box[0] if winner_box else None
        return sorted(done, key=lambda t: 0 if t is w else 1), pending

    monkeypatch.setattr(client, "_get_file_path_one", fake_one)
    monkeypatch.setattr(asyncio, "create_task", spy_create_task)
    monkeypatch.setattr(asyncio, "wait", ordered_wait)
    path = await client._probe_get_file_parallel(["tokA", "tokB"], "fid-race")
    assert path == "documents/file_9.ts"
    assert created
    for task in created:
        assert task.cancelled() or task._log_traceback is False, "unretrieved exception (F21)"
    await client.close()


@pytest.mark.asyncio
async def test_probe_retrieves_done_loser_on_early_raise(monkeypatch):
    client = TelegramClient(_settings(bot_tokens_pool=["tokA", "tokB"]))
    created: list[asyncio.Task] = []
    too_big_box: list[asyncio.Task] = []
    real_create_task = asyncio.create_task
    real_wait = asyncio.wait

    def spy_create_task(coro, *a, **kw):
        task = real_create_task(coro, *a, **kw)
        created.append(task)
        return task

    async def fake_one(token, file_id, *, resolve_timeout=None):
        if token == "tokA":
            too_big_box.append(asyncio.current_task())
            raise TelegramFileTooBigError("file is too big")
        raise _api_error(400)

    async def ordered_wait(fs, **kw):
        done, pending = await real_wait(fs, **kw)
        tb = too_big_box[0] if too_big_box else None
        return sorted(done, key=lambda t: 0 if t is tb else 1), pending

    monkeypatch.setattr(client, "_get_file_path_one", fake_one)
    monkeypatch.setattr(asyncio, "create_task", spy_create_task)
    monkeypatch.setattr(asyncio, "wait", ordered_wait)
    with pytest.raises(TelegramFileTooBigError):
        await client._probe_get_file_parallel(["tokA", "tokB"], "fid-big")
    for task in created:
        assert task.cancelled() or task._log_traceback is False, "unretrieved exception (F21)"
    await client.close()


# ---------------------------------------------------------------------------
# F19a: background persist retries transient SQLite lock timeouts
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_persist_retries_transient_lock_and_recovers(monkeypatch):
    monkeypatch.setattr(tm, "_DB_PERSIST_RETRY_DELAYS", (0.01, 0.01, 0.01))
    state = {"calls": 0}

    class _Session:
        async def execute(self, stmt):
            state["calls"] += 1
            if state["calls"] <= 2:
                raise TimeoutError("database is locked")
            return None

    @asynccontextmanager
    async def fake_scope():
        yield _Session()

    monkeypatch.setattr(tm, "session_scope", fake_scope)
    logger, events = _recorder()
    monkeypatch.setattr(tm, "log", logger)
    obj = _obj()
    resolved = await tm.get_or_refresh_file_path(
        obj, SimpleNamespace(get_file_path=_fake_get_file_path), _settings()
    )
    assert resolved.replace("\\", "/") == "/botapi-data/documents/file_1.ts"
    await asyncio.gather(*list(tm._DB_PERSIST_TASKS), return_exceptions=True)
    assert state["calls"] == 3
    assert not any(ev == "telegram.file_path_cache_persist_failed" for ev, _ in events)
    assert any(ev == "telegram.file_path_cache_persist_recovered" for ev, _ in events)


@pytest.mark.asyncio
async def test_persist_gives_up_after_budget_and_warns_once(monkeypatch):
    monkeypatch.setattr(tm, "_DB_PERSIST_RETRY_DELAYS", (0.01, 0.01, 0.01))
    state = {"calls": 0}

    class _Session:
        async def execute(self, stmt):
            state["calls"] += 1
            raise TimeoutError("database is locked")

    @asynccontextmanager
    async def fake_scope():
        yield _Session()

    monkeypatch.setattr(tm, "session_scope", fake_scope)
    logger, events = _recorder()
    monkeypatch.setattr(tm, "log", logger)
    obj = _obj()
    await tm.get_or_refresh_file_path(
        obj, SimpleNamespace(get_file_path=_fake_get_file_path), _settings()
    )
    await asyncio.gather(*list(tm._DB_PERSIST_TASKS), return_exceptions=True)
    assert state["calls"] == 4
    warns = [kw for ev, kw in events if ev == "telegram.file_path_cache_persist_failed"]
    assert len(warns) == 1
    assert warns[0]["attempts"] == 4


# ---------------------------------------------------------------------------
# Instrumentation: getFile RPC duration is logged (F19 root-cause measurement)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_file_path_duration_instrumentation(monkeypatch):
    logger, events = _recorder()
    monkeypatch.setattr(tm, "log", logger)

    async def slow_get(file_id):
        await asyncio.sleep(0.02)
        return "documents/file_7.ts"

    obj = _obj(id=None)  # no DB persist task for this test
    await tm.get_or_refresh_file_path(
        obj, SimpleNamespace(get_file_path=slow_get), _settings()
    )
    resolved_events = [kw for ev, kw in events if ev == "telegram.get_file_path_resolved"]
    assert len(resolved_events) == 1
    assert resolved_events[0]["duration_ms"] >= 15.0


@pytest.mark.asyncio
async def test_get_file_path_failure_instrumentation(monkeypatch):
    logger, events = _recorder()
    monkeypatch.setattr(tm, "log", logger)

    async def failing_get(file_id):
        raise _api_error(400)

    obj = _obj(id=None)
    with pytest.raises(TelegramAPIError):
        await tm.get_or_refresh_file_path(
            obj, SimpleNamespace(get_file_path=failing_get), _settings()
        )
    failed_events = [kw for ev, kw in events if ev == "telegram.get_file_path_failed"]
    assert len(failed_events) == 1
    assert failed_events[0]["error_type"] == "TelegramAPIError"
    assert failed_events[0]["duration_ms"] >= 0.0
