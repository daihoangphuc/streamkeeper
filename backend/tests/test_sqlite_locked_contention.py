"""Regression: prod 2027-01-02 'database is locked' on segment upload.

The post-upload telegram_objects upsert used a DEFERRED select-then-write
transaction: when another writer committed between the SELECT and the
INSERT, SQLite raised SQLITE_BUSY_SNAPSHOT immediately (busy_timeout does
not cover snapshot upgrades), 500ing upload-segment after the segment had
already reached Telegram. The write must take BEGIN IMMEDIATE and retry.
"""
from __future__ import annotations

import asyncio
import uuid

import pytest
from sqlalchemy import func, select, text

from packages.core.settings import Settings
from packages.db.models import Base, TelegramObject
from packages.db.session import engine, session_scope
from packages.storage.telegram import TelegramStorage


@pytest.mark.asyncio
async def test_telegram_object_upsert_survives_write_lock():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    key = f"locked-test-{uuid.uuid4()}/seg_00001.m4s"
    storage = TelegramStorage(Settings())

    # Hold the SQLite write lock from a separate connection, like a busy
    # worker writer, then release it while the upsert is in flight.
    async with engine.connect() as lock_conn:
        await lock_conn.execute(text("BEGIN IMMEDIATE"))
        await lock_conn.execute(
            text("UPDATE telegram_objects SET attempts = attempts WHERE 0")
        )

        def _mutate(obj) -> None:
            obj.state = "uploaded"
            obj.file_id = "file-locked-test"
            obj.size_bytes = 123

        task = asyncio.create_task(
            storage._write_telegram_object(
                key, _mutate, create={"content_type": "video/iso.segment"}
            )
        )
        await asyncio.sleep(0.3)
        assert not task.done()  # waiting on the lock, not dead with BUSY
        await lock_conn.rollback()

    assert await asyncio.wait_for(task, timeout=10) is True

    # Replay (node retry of the same segment) updates the same row.
    assert await storage._write_telegram_object(
        key, _mutate, create={"content_type": "video/iso.segment"}
    ) is True
    async with session_scope() as session:
        count = (
            await session.execute(
                select(func.count(TelegramObject.id)).where(
                    TelegramObject.storage_key == key
                )
            )
        ).scalar_one()
        obj = (
            await session.execute(
                select(TelegramObject).where(TelegramObject.storage_key == key)
            )
        ).scalar_one()
    assert count == 1
    assert obj.state == "uploaded"
    assert obj.file_id == "file-locked-test"
