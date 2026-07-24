"""add stop_requested column to recording_sessions

Revision ID: 0004
Revises: 0003
Create Date: 2026-07-24
"""
from alembic import op

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None

UP_STATEMENTS = [
    "ALTER TABLE recording_sessions ADD COLUMN IF NOT EXISTS stop_requested BOOLEAN NOT NULL DEFAULT FALSE;",
]

DOWN_STATEMENTS = [
    "ALTER TABLE recording_sessions DROP COLUMN IF EXISTS stop_requested;",
]


def upgrade() -> None:
    for stmt in UP_STATEMENTS:
        op.execute(stmt)


def downgrade() -> None:
    for stmt in DOWN_STATEMENTS:
        op.execute(stmt)
