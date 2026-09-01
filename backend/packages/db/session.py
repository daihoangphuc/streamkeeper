"""Async SQLAlchemy engine + session helpers."""
from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from packages.core.settings import get_settings


def _database_url_or_error(database_url: str | None) -> str:
    if not isinstance(database_url, str) or not database_url.strip():
        raise ValueError("DATABASE_URL must be set before creating the database engine")
    return database_url


_settings = get_settings()
_database_url = _database_url_or_error(_settings.database_url)
_is_sqlite = _database_url.startswith("sqlite+")
_engine_options = {"future": True}
if _is_sqlite:
    _engine_options["connect_args"] = {"timeout": 30}
else:
    _engine_options.update(pool_size=_settings.db_pool_size, max_overflow=_settings.db_max_overflow,
                           pool_pre_ping=True, pool_recycle=1800, pool_timeout=30)
engine = create_async_engine(_database_url, **_engine_options)

if _is_sqlite:
    from sqlalchemy import event

    @event.listens_for(engine.sync_engine, "connect")
    def _sqlite_pragmas(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        for pragma in ("PRAGMA journal_mode=WAL", "PRAGMA synchronous=NORMAL",
                       "PRAGMA busy_timeout=30000", "PRAGMA foreign_keys=ON",
                       "PRAGMA temp_store=MEMORY", "PRAGMA cache_size=-8192"):
            cursor.execute(pragma)
        cursor.close()
SessionFactory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)


@asynccontextmanager
async def session_scope() -> AsyncIterator[AsyncSession]:
    """Transactional scope: commit on success, rollback on error."""
    session = SessionFactory()
    try:
        yield session
        await session.commit()
    except Exception:
        await session.rollback()
        raise
    finally:
        await session.close()


async def get_session() -> AsyncIterator[AsyncSession]:
    """FastAPI dependency. Routers commit explicitly."""
    async with SessionFactory() as session:
        yield session


async def ensure_schema_compatibility() -> None:
    """Ensure newly added columns and tables exist even on older database files."""
    async with engine.begin() as conn:
        def _check(sync_conn):
            import sqlalchemy
            inspector = sqlalchemy.inspect(sync_conn)
            tables = inspector.get_table_names()
            if "recording_sessions" in tables:
                cols = [c["name"] for c in inspector.get_columns("recording_sessions")]
                if "node_region" not in cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE recording_sessions ADD COLUMN node_region TEXT"))
            if "worker_nodes" not in tables:
                from packages.db.models import WorkerNode
                WorkerNode.__table__.create(sync_conn, checkfirst=True)
            if "targets" in tables:
                sync_conn.execute(sqlalchemy.text("UPDATE targets SET check_interval_seconds = 60 WHERE check_interval_seconds < 60"))
        await conn.run_sync(_check)
