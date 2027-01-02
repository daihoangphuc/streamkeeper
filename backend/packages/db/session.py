"""Async SQLAlchemy engine + session helpers."""
from __future__ import annotations

import asyncio
import random
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import TypeVar

from sqlalchemy.exc import OperationalError
from sqlalchemy.exc import TimeoutError as SATimeoutError
from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from packages.core.settings import get_settings

_T = TypeVar("_T")


def _database_url_or_error(database_url: str | None) -> str:
    if not isinstance(database_url, str) or not database_url.strip():
        raise ValueError("DATABASE_URL must be set before creating the database engine")
    return database_url


_settings = get_settings()
_database_url = _database_url_or_error(_settings.database_url)
_is_sqlite = _database_url.startswith("sqlite+")
_is_sqlite_memory = _is_sqlite and ":memory:" in _database_url
_engine_options: dict = {"future": True}
if _is_sqlite:
    _engine_options["connect_args"] = {"timeout": 10}
    if not _is_sqlite_memory:
        # SQLAlchemy 2.1 uses AsyncAdaptedQueuePool(pool_size=5, max_overflow=10)
        # by default for file-backed aiosqlite! Without explicit bounds, api +
        # worker can spawn up to 30 aiosqlite threads (each holding 4 MiB cache).
        _sqlite_pool = max(1, int(getattr(_settings, "db_pool_size", 1) or 1))
        _sqlite_overflow = max(1, int(getattr(_settings, "db_max_overflow", 1) or 1))
        _engine_options.update(
            pool_size=_sqlite_pool,
            max_overflow=_sqlite_overflow,
            # 8s (was 5s in PR #20): under seek bursts a checkout that
            # waits and succeeds beats a 503 frag error + hls.js retry
            # storm; still bounded well under player frag timeouts.
            pool_timeout=8,
            pool_recycle=1800,
        )
else:
    _engine_options.update(pool_size=_settings.db_pool_size, max_overflow=_settings.db_max_overflow,
                           pool_pre_ping=True, pool_recycle=1800, pool_timeout=10)
engine = create_async_engine(_database_url, **_engine_options)

if _is_sqlite:
    from sqlalchemy import event

    @event.listens_for(engine.sync_engine, "connect")
    def _sqlite_pragmas(dbapi_connection, _connection_record):
        cfg = get_settings()
        cache_kb = max(512, abs(int(getattr(cfg, "sqlite_cache_size_kb", 4096))))
        mmap_mb = max(0, int(getattr(cfg, "sqlite_mmap_size_mb", 32)))
        mmap_bytes = mmap_mb * 1024 * 1024
        cursor = dbapi_connection.cursor()
        for pragma in (
            "PRAGMA journal_mode=WAL",
            "PRAGMA synchronous=NORMAL",
            "PRAGMA busy_timeout=10000",
            "PRAGMA foreign_keys=ON",
            "PRAGMA temp_store=MEMORY",
            "PRAGMA journal_size_limit=67108864",
            "PRAGMA wal_autocheckpoint=2000",
            f"PRAGMA cache_size=-{cache_kb}",
            f"PRAGMA mmap_size={mmap_bytes}",
        ):
            cursor.execute(pragma)
        cursor.close()
SessionFactory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)


def storage_key_prefix_filter(column, prefix: str):  # noqa: ANN001, ANN201
    """Return an index-friendly, wildcard-safe prefix predicate for TEXT storage_key columns.

    SQLite's default case-insensitive ``LIKE`` cannot use the BINARY B-tree index on
    ``storage_key`` and treats ``_`` in usernames as a single-character wildcard.
    A half-open range ``>= prefix`` AND ``< next_prefix`` uses the B-tree index on
    SQLite and avoids wildcard injection.
    """
    if not prefix:
        return column.is_not(None)
    if _is_sqlite and ord(prefix[-1]) < 0x10FFFF:
        upper = prefix[:-1] + chr(ord(prefix[-1]) + 1)
        return (column >= prefix) & (column < upper)
    return column.startswith(prefix, autoescape=True)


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


@asynccontextmanager
async def write_session_scope() -> AsyncIterator[AsyncSession]:
    """Write-oriented scope using BEGIN IMMEDIATE on SQLite so writers honor busy_timeout
    instead of failing immediately with SQLITE_BUSY on DEFERRED read->write upgrades."""
    session = SessionFactory()
    try:
        if _is_sqlite:
            from sqlalchemy import text as _sa_text

            await session.execute(_sa_text("BEGIN IMMEDIATE"))
        yield session
        await session.commit()
    except Exception:
        await session.rollback()
        raise
    finally:
        await session.close()


def is_pool_timeout_error(exc: BaseException) -> bool:
    """True when the bounded QueuePool could not hand out a connection in time.

    Distinct from SQLite lock contention: no statement ran, so callers may
    safely degrade (503 + Retry-After, or drop best-effort work) and node
    uploads may retry the same segment idempotently.
    """
    return isinstance(exc, SATimeoutError)


def is_sqlite_busy_error(exc: BaseException) -> bool:
    """True for SQLite lock contention worth retrying as a whole transaction.

    Covers SQLITE_BUSY ("database is locked") and SQLITE_BUSY_SNAPSHOT
    ("database is locked" raised on a DEFERRED read->write upgrade, which
    busy_timeout does not cover). Only OperationalError qualifies; other
    errors (integrity, programming) must surface immediately.
    """
    if not isinstance(exc, OperationalError):
        return False
    message = str(getattr(exc, "orig", exc)).lower()
    return "locked" in message or "busy" in message


async def retry_on_sqlite_busy(
    factory: Callable[[], Awaitable[_T]],
    *,
    attempts: int = 3,
    base_delay_seconds: float = 0.1,
    max_delay_seconds: float = 1.0,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    rand: Callable[[], float] = random.random,
) -> _T:
    """Retry an idempotent DB unit of work on SQLite lock contention.

    ``factory`` must open a FRESH transaction per call (e.g. a new
    write_session_scope) and be safe to re-run after a rollback: the retry
    replays the whole scope, never a single statement inside a stale
    snapshot. Non-busy errors and cancellation propagate immediately.
    """
    total = max(1, int(attempts))
    for attempt in range(total):
        try:
            return await factory()
        except OperationalError as exc:
            if attempt >= total - 1 or not is_sqlite_busy_error(exc):
                raise
            delay = min(
                max_delay_seconds,
                base_delay_seconds * (2**attempt),
            ) * (0.5 + rand())
            await sleep(delay)
    raise AssertionError("unreachable")  # pragma: no cover


async def get_session() -> AsyncIterator[AsyncSession]:
    """FastAPI dependency. Routers commit explicitly."""
    async with SessionFactory() as session:
        yield session


def _maybe_rebuild_sqlite_recording_files(sync_conn) -> bool:
    """Safely rebuild SQLite `recording_files` if it still has UNIQUE(session_id)
    or a strict owner_user_id FK without ON DELETE SET NULL.

    PRAGMA foreign_keys=OFF only takes effect outside a transaction in SQLite, so
    callers MUST execute this on an AUTOCOMMIT connection.
    """
    import sqlalchemy

    row = sync_conn.execute(
        sqlalchemy.text(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='recording_files'"
        )
    ).first()
    if not row or not row[0]:
        return False

    has_old_unique_session_id = False
    for idx in sync_conn.exec_driver_sql("PRAGMA index_list('recording_files')").fetchall():
        # PRAGMA index_list columns: (seq, name, unique, origin, partial)
        if not idx[2]:
            continue
        idx_name = str(idx[1]).replace("'", "''")
        idx_cols = [
            str(col[2])
            for col in sync_conn.exec_driver_sql(f"PRAGMA index_info('{idx_name}')").fetchall()
        ]
        if idx_cols == ["session_id"]:
            has_old_unique_session_id = True
            break

    has_strict_owner_fk = any(
        # PRAGMA foreign_key_list columns: (id, seq, table, from, to, on_update, on_delete, match)
        str(fk[3]) == "owner_user_id" and str(fk[6]).upper() != "SET NULL"
        for fk in sync_conn.exec_driver_sql("PRAGMA foreign_key_list('recording_files')").fetchall()
    )

    if not has_old_unique_session_id and not has_strict_owner_fk:
        return False

    inspector = sqlalchemy.inspect(sync_conn)
    existing_cols = [c["name"] for c in inspector.get_columns("recording_files")]

    sync_conn.exec_driver_sql("PRAGMA foreign_keys=OFF")
    try:
        sync_conn.exec_driver_sql("BEGIN IMMEDIATE")
        sync_conn.exec_driver_sql("DROP TABLE IF EXISTS recording_files__v2")
        sync_conn.exec_driver_sql(
            """
            CREATE TABLE recording_files__v2 (
                id CHAR(32) NOT NULL PRIMARY KEY,
                session_id CHAR(32) NOT NULL REFERENCES recording_sessions(id),
                owner_user_id CHAR(32) REFERENCES users(id) ON DELETE SET NULL,
                storage_key TEXT NOT NULL,
                thumbnail_key TEXT,
                storyboard_key TEXT,
                file_size_bytes BIGINT,
                duration_seconds INTEGER,
                resolution TEXT,
                video_codec TEXT,
                audio_codec TEXT,
                format TEXT NOT NULL DEFAULT 'mp4',
                segment_count INTEGER NOT NULL DEFAULT 0,
                start_seg_idx INTEGER,
                end_seg_idx INTEGER,
                checksum TEXT,
                state TEXT NOT NULL DEFAULT 'active',
                delete_progress_done INTEGER NOT NULL DEFAULT 0,
                delete_progress_total INTEGER NOT NULL DEFAULT 0,
                delete_error TEXT,
                deleted_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT uq_recording_files_session_storage_key UNIQUE (session_id, storage_key)
            )
            """
        )
        target_cols = {
            "id",
            "session_id",
            "owner_user_id",
            "storage_key",
            "thumbnail_key",
            "storyboard_key",
            "file_size_bytes",
            "duration_seconds",
            "resolution",
            "video_codec",
            "audio_codec",
            "format",
            "segment_count",
            "start_seg_idx",
            "end_seg_idx",
            "checksum",
            "state",
            "delete_progress_done",
            "delete_progress_total",
            "delete_error",
            "deleted_at",
            "created_at",
        }
        copy_cols = [c for c in existing_cols if c in target_cols]
        col_list = ", ".join(copy_cols)
        sync_conn.exec_driver_sql(
            f"INSERT INTO recording_files__v2 ({col_list}) SELECT {col_list} FROM recording_files"
        )
        sync_conn.exec_driver_sql("DROP TABLE recording_files")
        sync_conn.exec_driver_sql("ALTER TABLE recording_files__v2 RENAME TO recording_files")
        sync_conn.exec_driver_sql("COMMIT")
        return True
    except Exception:
        try:
            sync_conn.exec_driver_sql("ROLLBACK")
        except Exception:
            pass
        raise
    finally:
        sync_conn.exec_driver_sql("PRAGMA foreign_keys=ON")


async def _rebuild_sqlite_recording_files_drop_unique_session_id() -> None:
    """Safely rebuild SQLite `recording_files` without UNIQUE(session_id) while preserving all FKs."""
    if not _is_sqlite:
        return
    async with engine.connect() as conn:
        ac_conn = await conn.execution_options(isolation_level="AUTOCOMMIT")
        await ac_conn.run_sync(_maybe_rebuild_sqlite_recording_files)


async def ensure_schema_compatibility() -> None:
    """Ensure newly added columns and tables exist even on older database files."""
    await _rebuild_sqlite_recording_files_drop_unique_session_id()
    async with engine.begin() as conn:
        def _check(sync_conn):
            import sqlalchemy
            inspector = sqlalchemy.inspect(sync_conn)
            tables = inspector.get_table_names()
            if "recording_sessions" in tables:
                cols = [c["name"] for c in inspector.get_columns("recording_sessions")]
                if "node_region" not in cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE recording_sessions ADD COLUMN node_region TEXT"))
                if "title" not in cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE recording_sessions ADD COLUMN title TEXT"))
                if "storage_mode" not in cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE recording_sessions ADD COLUMN storage_mode TEXT"))
                if "storage_chat_id" not in cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE recording_sessions ADD COLUMN storage_chat_id TEXT"))
                if "storage_bot_token" not in cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE recording_sessions ADD COLUMN storage_bot_token TEXT"))
                if "next_retry_at" not in cols:
                    # Durable finalize retry (migration 0036); bootstrap keeps
                    # older DB files working before Alembic runs.
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE recording_sessions ADD COLUMN next_retry_at TIMESTAMP WITH TIME ZONE"))
            if "recording_files" in tables:
                rf_cols = [c["name"] for c in inspector.get_columns("recording_files")]
                if "low_variant_state" not in rf_cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE recording_files ADD COLUMN low_variant_state TEXT"))
                if "low_variant_bytes" not in rf_cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE recording_files ADD COLUMN low_variant_bytes BIGINT"))
            if "worker_nodes" not in tables:
                from packages.db.models import WorkerNode
                WorkerNode.__table__.create(sync_conn, checkfirst=True)
            else:
                cols = [c["name"] for c in inspector.get_columns("worker_nodes")]
                if "admin_tier" not in cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE worker_nodes ADD COLUMN admin_tier INTEGER"))
            from packages.db.models import EdgeNodeToken
            if "edge_node_tokens" not in tables:
                EdgeNodeToken.__table__.create(sync_conn, checkfirst=True)
            if "user_targets" in tables:
                cols = [c["name"] for c in inspector.get_columns("user_targets")]
                if "status" not in cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE user_targets ADD COLUMN status TEXT NOT NULL DEFAULT 'active'"))
                if "quality_pref" not in cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE user_targets ADD COLUMN quality_pref TEXT NOT NULL DEFAULT 'source'"))
                if "check_interval_seconds" not in cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE user_targets ADD COLUMN check_interval_seconds INTEGER NOT NULL DEFAULT 60"))
                if "is_favorite" not in cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE user_targets ADD COLUMN is_favorite BOOLEAN NOT NULL DEFAULT FALSE"))
            if "user_recordings" not in tables:
                from packages.db.models import UserRecording
                UserRecording.__table__.create(sync_conn, checkfirst=True)
                sync_conn.execute(sqlalchemy.text("""
                    INSERT OR IGNORE INTO user_recordings (user_id, recording_file_id, created_at)
                    SELECT ut.user_id, rf.id, rf.created_at
                    FROM recording_files rf
                    JOIN recording_sessions rs ON rs.id = rf.session_id
                    JOIN targets t ON t.id = rs.target_id
                    JOIN user_targets ut ON ut.target_id = t.id
                    WHERE rf.state != 'deleted'
                """))
            if "users" in tables:
                u_cols = [c["name"] for c in inspector.get_columns("users")]
                if "auth_subject" not in u_cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE users ADD COLUMN auth_subject TEXT"))
                if "name" not in u_cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE users ADD COLUMN name TEXT"))
                if "picture" not in u_cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE users ADD COLUMN picture TEXT"))
                if "plan_tier" not in u_cols:
                    sync_conn.execute(sqlalchemy.text("ALTER TABLE users ADD COLUMN plan_tier TEXT"))
                    sync_conn.execute(
                        sqlalchemy.text(
                            "UPDATE users SET plan_tier = 'unlimited' "
                            "WHERE plan_tier IS NULL AND LOWER(role) IN ('owner', 'admin')"
                        )
                    )
                    sync_conn.execute(
                        sqlalchemy.text("UPDATE users SET plan_tier = 'free' WHERE plan_tier IS NULL")
                    )
                if "max_targets_override" not in u_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE users ADD COLUMN max_targets_override INTEGER")
                    )
                if "plan_expires_at" not in u_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE users ADD COLUMN plan_expires_at TIMESTAMP")
                    )
                if "is_suspended" not in u_cols:
                    sync_conn.execute(
                        sqlalchemy.text(
                            "ALTER TABLE users ADD COLUMN is_suspended BOOLEAN NOT NULL DEFAULT FALSE"
                        )
                    )
                if "suspended_reason" not in u_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE users ADD COLUMN suspended_reason TEXT")
                    )
                if "privacy_consent_at" not in u_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE users ADD COLUMN privacy_consent_at TIMESTAMP")
                    )
                if "privacy_policy_version" not in u_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE users ADD COLUMN privacy_policy_version TEXT")
                    )
                for s3_col in (
                    "s3_endpoint_url",
                    "s3_region",
                    "s3_bucket",
                    "s3_access_key_id",
                    "s3_secret_access_key",
                    "s3_prefix",
                ):
                    if s3_col not in u_cols:
                        sync_conn.execute(
                            sqlalchemy.text(f"ALTER TABLE users ADD COLUMN {s3_col} TEXT")
                        )
            from packages.db.models import (
                AuditLog,
                Organization,
                OrganizationMember,
                PaymentOrder,
                Permission,
                Role,
                RolePermission,
            )
            if "organizations" not in tables:
                Organization.__table__.create(sync_conn, checkfirst=True)
            if "organization_members" not in tables:
                OrganizationMember.__table__.create(sync_conn, checkfirst=True)
            if "roles" not in tables:
                Role.__table__.create(sync_conn, checkfirst=True)
            if "permissions" not in tables:
                Permission.__table__.create(sync_conn, checkfirst=True)
            if "role_permissions" not in tables:
                RolePermission.__table__.create(sync_conn, checkfirst=True)
            if "audit_logs" not in tables:
                AuditLog.__table__.create(sync_conn, checkfirst=True)
            if "payment_orders" not in tables:
                PaymentOrder.__table__.create(sync_conn, checkfirst=True)
            else:
                po_cols = [c["name"] for c in inspector.get_columns("payment_orders")]
                if "checkout_url" not in po_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE payment_orders ADD COLUMN checkout_url TEXT")
                    )
                if "polar_subscription_id" not in po_cols:
                    sync_conn.execute(
                        sqlalchemy.text(
                            "ALTER TABLE payment_orders ADD COLUMN polar_subscription_id TEXT"
                        )
                    )
                if "refunded_at" not in po_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE payment_orders ADD COLUMN refunded_at TIMESTAMP")
                    )
                if "refund_reason" not in po_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE payment_orders ADD COLUMN refund_reason TEXT")
                    )
            sync_conn.execute(
                sqlalchemy.text(
                    "CREATE INDEX IF NOT EXISTS ix_payment_orders_polar_subscription_id"
                    " ON payment_orders(polar_subscription_id)"
                )
            )
            sync_conn.execute(
                sqlalchemy.text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_orders_provider_tx_id"
                    " ON payment_orders(provider_tx_id)"
                )
            )
            sync_conn.execute(
                sqlalchemy.text(
                    "CREATE INDEX IF NOT EXISTS ix_payment_orders_user_created"
                    " ON payment_orders(user_id, created_at)"
                )
            )
            sync_conn.execute(
                sqlalchemy.text(
                    "CREATE INDEX IF NOT EXISTS ix_payment_orders_status_expires"
                    " ON payment_orders(status, expires_at)"
                )
            )
            if "audit_logs" in tables:
                sync_conn.execute(
                    sqlalchemy.text(
                        "CREATE INDEX IF NOT EXISTS ix_audit_logs_user_created"
                        " ON audit_logs(user_id, created_at)"
                    )
                )
            if "targets" in tables:
                sync_conn.execute(sqlalchemy.text("UPDATE targets SET check_interval_seconds = 60 WHERE check_interval_seconds < 60"))
                sync_conn.execute(sqlalchemy.text("CREATE INDEX IF NOT EXISTS idx_targets_status ON targets(status)"))
                is_live_cond = "is_live = 1" if sync_conn.dialect.name == "sqlite" else "is_live IS TRUE"
                sync_conn.execute(
                    sqlalchemy.text(
                        f"CREATE INDEX IF NOT EXISTS idx_targets_is_live ON targets(is_live) WHERE {is_live_cond}"
                    )
                )
            if "users" in tables:
                sync_conn.execute(sqlalchemy.text("CREATE INDEX IF NOT EXISTS ix_users_api_key_hash ON users(api_key_hash)"))
            if "user_targets" in tables:
                sync_conn.execute(sqlalchemy.text("CREATE INDEX IF NOT EXISTS ix_user_targets_target_id ON user_targets(target_id)"))
            if "recording_sessions" in tables:
                sync_conn.execute(sqlalchemy.text("CREATE INDEX IF NOT EXISTS idx_recording_sessions_target_id ON recording_sessions(target_id)"))
                sync_conn.execute(sqlalchemy.text("CREATE INDEX IF NOT EXISTS idx_recording_sessions_status ON recording_sessions(status)"))
                sync_conn.execute(
                    sqlalchemy.text(
                        "CREATE INDEX IF NOT EXISTS idx_recording_sessions_worker_status ON recording_sessions(worker_id, status)"
                    )
                )
                sync_conn.execute(
                    sqlalchemy.text(
                        "CREATE INDEX IF NOT EXISTS idx_recording_sessions_target_created ON recording_sessions(target_id, created_at)"
                    )
                )
                sync_conn.execute(
                    sqlalchemy.text(
                        "CREATE INDEX IF NOT EXISTS idx_recording_sessions_status_next_retry"
                        " ON recording_sessions(status, next_retry_at)"
                    )
                )
            if "recording_files" in tables:
                rf_cols = [c["name"] for c in inspector.get_columns("recording_files")]
                if "owner_user_id" not in rf_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE recording_files ADD COLUMN owner_user_id CHAR(32)")
                    )
                if "start_seg_idx" not in rf_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE recording_files ADD COLUMN start_seg_idx INTEGER")
                    )
                if "end_seg_idx" not in rf_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE recording_files ADD COLUMN end_seg_idx INTEGER")
                    )
                if sync_conn.dialect.name != "sqlite":
                    sync_conn.execute(
                        sqlalchemy.text(
                            "ALTER TABLE recording_files DROP CONSTRAINT IF EXISTS uq_recording_files_session_id"
                        )
                    )
                has_session_key_uq = any(
                    list(uq.get("column_names") or []) == ["session_id", "storage_key"]
                    for uq in inspector.get_unique_constraints("recording_files")
                ) or any(
                    idx.get("unique") and list(idx.get("column_names") or []) == ["session_id", "storage_key"]
                    for idx in inspector.get_indexes("recording_files")
                )
                if not has_session_key_uq:
                    sync_conn.execute(
                        sqlalchemy.text(
                            "CREATE UNIQUE INDEX IF NOT EXISTS uq_recording_files_session_storage_key "
                            "ON recording_files(session_id, storage_key)"
                        )
                    )
                sync_conn.execute(sqlalchemy.text("CREATE INDEX IF NOT EXISTS idx_recording_files_session_id ON recording_files(session_id)"))
                sync_conn.execute(sqlalchemy.text("CREATE INDEX IF NOT EXISTS idx_recording_files_owner_user_id ON recording_files(owner_user_id)"))
                sync_conn.execute(sqlalchemy.text("CREATE INDEX IF NOT EXISTS idx_recording_files_state ON recording_files(state)"))
                sync_conn.execute(sqlalchemy.text("CREATE INDEX IF NOT EXISTS idx_recording_files_created_at ON recording_files(created_at)"))
                sync_conn.execute(
                    sqlalchemy.text(
                        "CREATE INDEX IF NOT EXISTS idx_recording_files_state_created_at ON recording_files(state, created_at)"
                    )
                )
            if "user_recording_windows" not in tables:
                from packages.db.models import UserRecordingWindow
                UserRecordingWindow.__table__.create(sync_conn, checkfirst=True)
            sync_conn.execute(
                sqlalchemy.text(
                    "CREATE INDEX IF NOT EXISTS idx_urw_recording_file_id"
                    " ON user_recording_windows(recording_file_id)"
                )
            )
            if "processed_webhook_events" not in tables:
                from packages.db.models import ProcessedWebhookEvent
                ProcessedWebhookEvent.__table__.create(sync_conn, checkfirst=True)
            if "revoked_identities" not in tables:
                from packages.db.models import RevokedIdentity
                RevokedIdentity.__table__.create(sync_conn, checkfirst=True)
            if "webhooks" in tables:
                sync_conn.execute(sqlalchemy.text("CREATE INDEX IF NOT EXISTS ix_webhooks_user_id ON webhooks(user_id)"))
            if "telegram_objects" in tables:
                to_cols = [c["name"] for c in inspector.get_columns("telegram_objects")]
                if "bot_id" not in to_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE telegram_objects ADD COLUMN bot_id TEXT")
                    )
                if "r2_state" not in to_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE telegram_objects ADD COLUMN r2_state TEXT")
                    )
                if "r2_mirrored_at" not in to_cols:
                    sync_conn.execute(
                        sqlalchemy.text(
                            "ALTER TABLE telegram_objects ADD COLUMN r2_mirrored_at DATETIME"
                        )
                    )
                if "r2_last_error" not in to_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE telegram_objects ADD COLUMN r2_last_error TEXT")
                    )
                if "r2_attempts" not in to_cols:
                    sync_conn.execute(
                        sqlalchemy.text(
                            "ALTER TABLE telegram_objects ADD COLUMN r2_attempts INTEGER NOT NULL DEFAULT 0"
                        )
                    )
                sync_conn.execute(
                    sqlalchemy.text(
                        "CREATE INDEX IF NOT EXISTS ix_telegram_objects_file_id_state"
                        " ON telegram_objects(file_id, state)"
                    )
                )
                sync_conn.execute(
                    sqlalchemy.text(
                        "CREATE INDEX IF NOT EXISTS ix_telegram_objects_r2_state"
                        " ON telegram_objects(r2_state)"
                    )
                )
        await conn.run_sync(_check)
