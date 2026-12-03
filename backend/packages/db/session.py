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
    _engine_options["connect_args"] = {"timeout": 60}
else:
    _engine_options.update(pool_size=_settings.db_pool_size, max_overflow=_settings.db_max_overflow,
                           pool_pre_ping=True, pool_recycle=1800, pool_timeout=60)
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
            "PRAGMA busy_timeout=60000",
            "PRAGMA foreign_keys=ON",
            "PRAGMA temp_store=MEMORY",
            f"PRAGMA cache_size=-{cache_kb}",
            f"PRAGMA mmap_size={mmap_bytes}",
        ):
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


async def _rebuild_sqlite_recording_files_drop_unique_session_id() -> None:
    """Safely rebuild SQLite `recording_files` without UNIQUE(session_id) while preserving all FKs.

    PRAGMA foreign_keys=OFF only takes effect outside a transaction in SQLite, so
    this runs on an AUTOCOMMIT connection before the main schema transaction.
    """
    if not _is_sqlite:
        return
    import sqlalchemy

    def _maybe_rebuild(sync_conn) -> None:
        row = sync_conn.execute(
            sqlalchemy.text(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name='recording_files'"
            )
        ).first()
        if not row or not row[0]:
            return
        create_sql = str(row[0])
        sql_lower = create_sql.lower()
        has_unique = "uq_recording_files_session_id" in sql_lower or (
            "unique" in sql_lower and "session_id" in sql_lower
        )
        if not has_unique:
            return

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
                    owner_user_id CHAR(32) REFERENCES users(id),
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
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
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
        except Exception:
            try:
                sync_conn.exec_driver_sql("ROLLBACK")
            except Exception:
                pass
            raise
        finally:
            sync_conn.exec_driver_sql("PRAGMA foreign_keys=ON")

    async with engine.connect() as conn:
        ac_conn = await conn.execution_options(isolation_level="AUTOCOMMIT")
        await ac_conn.run_sync(_maybe_rebuild)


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
            if "worker_nodes" not in tables:
                from packages.db.models import WorkerNode
                WorkerNode.__table__.create(sync_conn, checkfirst=True)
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
            if "webhooks" in tables:
                sync_conn.execute(sqlalchemy.text("CREATE INDEX IF NOT EXISTS ix_webhooks_user_id ON webhooks(user_id)"))
            if "telegram_objects" in tables:
                to_cols = [c["name"] for c in inspector.get_columns("telegram_objects")]
                if "bot_id" not in to_cols:
                    sync_conn.execute(
                        sqlalchemy.text("ALTER TABLE telegram_objects ADD COLUMN bot_id TEXT")
                    )
        await conn.run_sync(_check)
