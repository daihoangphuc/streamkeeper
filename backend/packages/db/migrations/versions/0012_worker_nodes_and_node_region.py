"""worker_nodes table and recording_sessions.node_region

Revision ID: 0012
Revises: 0011
Create Date: 2026-08-31
"""
from alembic import op

revision = "0012"
down_revision = "0011"
branch_labels = None
depends_on = None

UP_STATEMENTS = [
    """
    CREATE TABLE IF NOT EXISTS worker_nodes (
        id UUID PRIMARY KEY,
        node_name TEXT UNIQUE NOT NULL,
        hostname TEXT,
        ip_address TEXT,
        region TEXT NOT NULL DEFAULT 'default',
        max_slots INTEGER NOT NULL DEFAULT 5,
        active_slots INTEGER NOT NULL DEFAULT 0,
        cpu_usage_pct INTEGER NOT NULL DEFAULT 0,
        memory_usage_pct INTEGER NOT NULL DEFAULT 0,
        disk_free_gb INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'online',
        auth_token_hash TEXT,
        version TEXT,
        last_heartbeat_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );
    """,
    "CREATE INDEX IF NOT EXISTS ix_worker_nodes_status ON worker_nodes(status);",
    "CREATE INDEX IF NOT EXISTS ix_worker_nodes_region ON worker_nodes(region);",
    "ALTER TABLE recording_sessions ADD COLUMN IF NOT EXISTS node_region TEXT;",
]

DOWN_STATEMENTS = [
    "ALTER TABLE recording_sessions DROP COLUMN IF EXISTS node_region;",
    "DROP TABLE IF EXISTS worker_nodes;",
]


def upgrade() -> None:
    for stmt in UP_STATEMENTS:
        op.execute(stmt)


def downgrade() -> None:
    for stmt in DOWN_STATEMENTS:
        op.execute(stmt)
