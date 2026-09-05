"""add index on recording_sessions.worker_id

Revision ID: 0015
Revises: 0014
Create Date: 2026-09-05
"""
from alembic import op

revision = "0015"
down_revision = "0014"
branch_labels = None
depends_on = None

UP_STATEMENTS = [
    "CREATE INDEX IF NOT EXISTS idx_recording_sessions_worker_id ON recording_sessions(worker_id);",
]

DOWN_STATEMENTS = [
    "DROP INDEX IF EXISTS idx_recording_sessions_worker_id;",
]


def upgrade() -> None:
    for stmt in UP_STATEMENTS:
        op.execute(stmt)


def downgrade() -> None:
    for stmt in DOWN_STATEMENTS:
        op.execute(stmt)
