"""Guard the per-connection SQLite PRAGMAs that keep api+worker concurrency sane."""
from __future__ import annotations

import pytest
from sqlalchemy import text

from packages.db.session import engine


@pytest.mark.asyncio
async def test_every_connection_gets_the_required_pragmas():
    async with engine.begin() as conn:
        pragmas = {
            name: (await conn.execute(text(f"PRAGMA {name}"))).scalar()
            for name in (
                "journal_mode",
                "synchronous",
                "busy_timeout",
                "foreign_keys",
                "temp_store",
                "cache_size",
                "mmap_size",
            )
        }
    assert pragmas["journal_mode"] == "wal"
    assert pragmas["synchronous"] == 1          # NORMAL
    assert pragmas["busy_timeout"] == 10000  # bounded wait: fail fast, no 60s convoy
    assert pragmas["foreign_keys"] == 1
    assert pragmas["temp_store"] == 2           # MEMORY
    assert pragmas["cache_size"] == -4096
    assert pragmas["mmap_size"] == 32 * 1024 * 1024
