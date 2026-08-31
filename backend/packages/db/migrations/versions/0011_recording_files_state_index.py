"""index recording_files.state cho delete sweeper + SSE snapshot

Revision ID: 0011
Revises: 0010
Create Date: 2026-08-31
"""
from alembic import op

revision = "0011"
down_revision = "0010"
branch_labels = None
depends_on = None

UP_STATEMENTS = [
    # Hot query: delete_sweep_once (moi 60s) va _deleting_snapshot cua SSE
    # loc WHERE state = 'deleting'; retention_cleanup loc state = 'active'.
    "CREATE INDEX IF NOT EXISTS idx_recording_files_state ON recording_files(state);",
]

DOWN_STATEMENTS = [
    "DROP INDEX IF EXISTS idx_recording_files_state;",
]


def upgrade() -> None:
    for stmt in UP_STATEMENTS:
        op.execute(stmt)


def downgrade() -> None:
    for stmt in DOWN_STATEMENTS:
        op.execute(stmt)
