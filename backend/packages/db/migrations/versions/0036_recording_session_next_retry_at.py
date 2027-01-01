"""Add durable finalize retry schedule to recording_sessions.

Revision ID: 0036
Revises: 0035

next_retry_at persists when a failed/paused/cancelled finalize attempt
should be retried; the backend-agnostic sweeper in reconcile.py re-enqueues
due sessions, so retries survive worker restarts and queue-full drops.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0036"
down_revision = "0035"
branch_labels = None
depends_on = None

_TABLE_NAME = "recording_sessions"
_COLUMN_NAME = "next_retry_at"
_INDEX_NAME = "idx_recording_sessions_status_next_retry"


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if _TABLE_NAME not in set(inspector.get_table_names()):
        return
    existing = {col["name"] for col in inspector.get_columns(_TABLE_NAME)}
    if _COLUMN_NAME not in existing:
        op.add_column(
            _TABLE_NAME,
            sa.Column(_COLUMN_NAME, sa.DateTime(timezone=True), nullable=True),
        )
    existing_indexes = {idx["name"] for idx in inspector.get_indexes(_TABLE_NAME)}
    if _INDEX_NAME not in existing_indexes:
        op.create_index(_INDEX_NAME, _TABLE_NAME, ["status", _COLUMN_NAME])


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if _TABLE_NAME not in set(inspector.get_table_names()):
        return
    existing_indexes = {idx["name"] for idx in inspector.get_indexes(_TABLE_NAME)}
    if _INDEX_NAME in existing_indexes:
        op.drop_index(_INDEX_NAME, table_name=_TABLE_NAME)
    existing = {col["name"] for col in inspector.get_columns(_TABLE_NAME)}
    if _COLUMN_NAME in existing:
        # batch mode: SQLite cannot DROP COLUMN on older versions.
        with op.batch_alter_table(_TABLE_NAME) as batch_op:
            batch_op.drop_column(_COLUMN_NAME)
