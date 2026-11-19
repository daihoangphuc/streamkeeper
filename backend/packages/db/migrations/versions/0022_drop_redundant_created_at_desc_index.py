"""Drop the redundant recording_sessions(created_at DESC) index.

Revision ID: 0022
Revises: 0021

Migration 0003 created a DESC index; 0021 created a plain created_at index.
SQLite can scan a B-tree backwards, so the DESC index is pure redundancy:
extra pages plus a write on every INSERT into recording_sessions. Both
operations are IF EXISTS / IF NOT EXISTS, so upgrading and downgrading are
idempotent and safe to re-run after a partial deploy.
"""
import sqlalchemy as sa
from alembic import op

revision = "0022"
down_revision = "0021"
branch_labels = None
depends_on = None

_INDEX_NAME = "idx_recording_sessions_created_at_desc"


def upgrade() -> None:
    bind = op.get_bind()
    if "recording_sessions" not in sa.inspect(bind).get_table_names():
        return
    op.execute(f"DROP INDEX IF EXISTS {_INDEX_NAME}")


def downgrade() -> None:
    bind = op.get_bind()
    if "recording_sessions" not in sa.inspect(bind).get_table_names():
        return
    op.execute(
        f"CREATE INDEX IF NOT EXISTS {_INDEX_NAME} ON recording_sessions(created_at DESC)"
    )
