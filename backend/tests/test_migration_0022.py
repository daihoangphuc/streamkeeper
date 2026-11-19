"""Migration 0022 must drop only the redundant DESC index, idempotently."""
from __future__ import annotations

import importlib.util
from pathlib import Path

from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine

_MIGRATION = (
    Path(__file__).resolve().parents[1]
    / "packages/db/migrations/versions/0022_drop_redundant_created_at_desc_index.py"
)
_DESC = "idx_recording_sessions_created_at_desc"
_KEEP = "ix_recording_sessions_created_at"


def _load_module():
    spec = importlib.util.spec_from_file_location("m0022", _MIGRATION)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def _indexes(conn) -> set[str]:
    return {
        row[0]
        for row in conn.exec_driver_sql(
            "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='recording_sessions'"
        )
    }


def test_migration_is_idempotent_and_reversible():
    engine = create_engine("sqlite://")
    with engine.connect() as conn:
        conn.exec_driver_sql("CREATE TABLE recording_sessions (id TEXT PRIMARY KEY, created_at TEXT)")
        conn.exec_driver_sql(f"CREATE INDEX {_DESC} ON recording_sessions(created_at DESC)")
        conn.exec_driver_sql(f"CREATE INDEX {_KEEP} ON recording_sessions(created_at)")

        module = _load_module()
        with Operations.context(MigrationContext.configure(conn)):
            module.upgrade()
            assert _DESC not in _indexes(conn)
            assert _KEEP in _indexes(conn)
            module.upgrade()  # second run must be a no-op

            module.downgrade()
            assert _DESC in _indexes(conn)
            assert _KEEP in _indexes(conn)
            module.downgrade()  # idempotent
    engine.dispose()
