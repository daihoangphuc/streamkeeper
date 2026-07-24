"""add performance indexes for query optimization

Revision ID: 0003
Revises: 0002
Create Date: 2026-07-24
"""
from alembic import op

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None

UP_STATEMENTS = [
    "CREATE INDEX IF NOT EXISTS idx_recording_sessions_target_id ON recording_sessions(target_id);",
    "CREATE INDEX IF NOT EXISTS idx_recording_sessions_status ON recording_sessions(status);",
    "CREATE INDEX IF NOT EXISTS idx_recording_sessions_created_at_desc ON recording_sessions(created_at DESC);",
    "CREATE INDEX IF NOT EXISTS idx_recording_files_created_at ON recording_files(created_at);",
    "CREATE INDEX IF NOT EXISTS idx_recording_files_session_id ON recording_files(session_id);",
    "CREATE INDEX IF NOT EXISTS idx_targets_status ON targets(status);",
]

DOWN_STATEMENTS = [
    "DROP INDEX IF EXISTS idx_recording_sessions_target_id;",
    "DROP INDEX IF EXISTS idx_recording_sessions_status;",
    "DROP INDEX IF EXISTS idx_recording_sessions_created_at_desc;",
    "DROP INDEX IF EXISTS idx_recording_files_created_at;",
    "DROP INDEX IF EXISTS idx_recording_files_session_id;",
    "DROP INDEX IF EXISTS idx_targets_status;",
]


def upgrade() -> None:
    for stmt in UP_STATEMENTS:
        op.execute(stmt)


def downgrade() -> None:
    for stmt in DOWN_STATEMENTS:
        op.execute(stmt)
