"""Rehearsal script for CI/CD migration upgrade -> failed deploy -> DB+schema rollback.

Runs completely offline using a seeded temporary SQLite database:
1. Upgrades a seeded SQLite database to Alembic revision 0020.
2. Creates a gzipped snapshot via the production maintenance backup path.
3. Simulates migrating forward to head (0021) + post-deploy state mutation.
4. Executes `apps.bootstrap.restore_sqlite_backup` (rollback to pre-deploy snapshot + WAL/SHM cleanup).
5. Verifies Alembic revision == 0020, PRAGMA integrity_check == 'ok', and exact seeded row counts.
6. Re-applies `alembic upgrade head` (0021) + downgrade to 0015 + upgrade head cleanly.
"""
from __future__ import annotations

import gzip
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import uuid
from pathlib import Path

from alembic import command
from alembic.config import Config

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


def _make_alembic_cfg(db_file: Path) -> Config:
    cfg = Config(str(BACKEND_DIR / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND_DIR / "packages" / "db" / "migrations"))
    cfg.set_main_option("sqlalchemy.url", f"sqlite:///{db_file.as_posix()}")
    return cfg


def rehearse() -> dict[str, object]:
    tmp = Path(tempfile.mkdtemp(prefix="sk-rollback-rehearsal-"))
    db_file = tmp / "streamkeeper.db"
    backup_gz = tmp / "pre_deploy.db.gz"
    try:
        os.environ.setdefault("ENV", "development")
        os.environ.setdefault("SECRET_KEY", "rehearsal-secret-key-at-least-32-chars")
        os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///{db_file.as_posix()}"

        from apps.bootstrap import _stamp_alembic_head_if_empty, restore_sqlite_backup
        from apps.postprocess_worker.maintenance import (
            _quick_check_sync,
            _vacuum_into_sync,
        )
        from packages.db.models import Base
        from sqlalchemy import create_engine, text

        # Initialize SQLite schema identically to `bootstrap init-sqlite` then step down to 0020
        init_engine = create_engine(f"sqlite:///{db_file.as_posix()}")
        with init_engine.begin() as conn:
            Base.metadata.create_all(conn)
            conn.execute(text("INSERT INTO platforms (code, display_name, adapter_class, is_enabled) VALUES ('tiktok', 'TikTok', 'packages.adapters.tiktok.adapter.TikTokAdapter', 1)"))
            _stamp_alembic_head_if_empty(conn)
        init_engine.dispose()

        cfg = _make_alembic_cfg(db_file)
        command.downgrade(cfg, "0020")

        # Seed realistic production-like rows across tables
        uid = str(uuid.uuid4())
        tid = str(uuid.uuid4())
        sid = str(uuid.uuid4())
        rfid = str(uuid.uuid4())
        conn = sqlite3.connect(db_file)
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute(
                "INSERT INTO users (id, email, api_key_hash, role) VALUES (?, ?, ?, ?)",
                (uid, "rehearsal@streamkeeper.local", "hash123", "owner"),
            )
            plat_id = conn.execute("SELECT id FROM platforms WHERE code='tiktok'").fetchone()[0]
            conn.execute(
                "INSERT INTO targets (id, platform_id, external_username, status, quality_pref, check_interval_seconds, consecutive_failures, metadata) VALUES (?, ?, ?, 'active', 'source', 60, 0, '{}')",
                (tid, plat_id, "creator_rehearsal"),
            )
            conn.execute(
                "INSERT INTO user_targets (user_id, target_id, status, quality_pref, check_interval_seconds) VALUES (?, ?, 'active', 'source', 60)",
                (uid, tid),
            )
            conn.execute(
                "INSERT INTO recording_sessions (id, target_id, status, room_external_id, retry_count) VALUES (?, ?, 'completed', 'room123', 0)",
                (sid, tid),
            )
            conn.execute(
                "INSERT INTO recording_files (id, session_id, storage_key, format, state, file_size_bytes) VALUES (?, ?, 'tiktok/creator/s1/master.m3u8', 'hls', 'active', 4096)",
                (rfid, sid),
            )
            conn.execute(
                "INSERT INTO user_recordings (user_id, recording_file_id) VALUES (?, ?)",
                (uid, rfid),
            )
            conn.commit()
        finally:
            conn.close()

        # Pre-deploy offline snapshot
        snap_raw = tmp / "snap.db"
        _vacuum_into_sync(str(db_file), str(snap_raw))
        assert _quick_check_sync(str(snap_raw)).lower() == "ok"
        with open(snap_raw, "rb") as src, gzip.open(backup_gz, "wb") as dst:
            shutil.copyfileobj(src, dst)

        # Simulate forward deploy migration to head + partial bad write
        command.upgrade(cfg, "head")
        conn = sqlite3.connect(db_file)
        try:
            head_rev = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
            conn.execute("DELETE FROM targets WHERE id = ?", (tid,))
            conn.commit()
        finally:
            conn.close()
        assert head_rev != "0020"

        # Simulate failed smoke test -> automatic restore-backup rollback
        restored = restore_sqlite_backup(str(backup_gz), str(db_file))
        assert restored["integrity"] == "ok"
        assert restored["alembic_version"] == "0020"
        assert restored["counts"]["targets"] == 1
        assert restored["counts"]["recording_files"] == 1
        assert not Path(str(db_file) + "-wal").exists()
        assert not Path(str(db_file) + "-shm").exists()

        # Verify forward-backwards-forward migration reversibility down to 0015
        command.upgrade(cfg, "head")
        command.downgrade(cfg, "0015")
        command.upgrade(cfg, "head")
        conn = sqlite3.connect(db_file)
        try:
            final_rev = conn.execute("SELECT version_num FROM alembic_version").fetchone()[0]
            integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
        finally:
            conn.close()
        assert integrity == "ok"

        return {
            "status": "ok",
            "pre_deploy_rev": "0020",
            "upgraded_head_rev": head_rev,
            "rolled_back_rev": restored["alembic_version"],
            "reupgraded_rev": final_rev,
            "restored_counts": restored["counts"],
        }
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    result = rehearse()
    print(json.dumps(result, indent=2))
