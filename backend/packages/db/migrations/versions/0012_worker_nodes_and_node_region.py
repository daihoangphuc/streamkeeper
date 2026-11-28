"""worker_nodes table and recording_sessions.node_region

Revision ID: 0012
Revises: 0011
Create Date: 2026-08-31
"""
import sqlalchemy
from alembic import op

revision = "0012"
down_revision = "0011"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    inspector = sqlalchemy.inspect(conn)
    tables = inspector.get_table_names()

    if "worker_nodes" not in tables:
        op.execute(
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
            """
        )
        op.execute("CREATE INDEX IF NOT EXISTS ix_worker_nodes_status ON worker_nodes(status);")
        op.execute("CREATE INDEX IF NOT EXISTS ix_worker_nodes_region ON worker_nodes(region);")

    if "recording_sessions" in tables:
        columns = [c["name"] for c in inspector.get_columns("recording_sessions")]
        if "node_region" not in columns:
            op.execute("ALTER TABLE recording_sessions ADD COLUMN node_region TEXT;")


def downgrade() -> None:
    conn = op.get_bind()
    inspector = sqlalchemy.inspect(conn)
    tables = inspector.get_table_names()

    if "recording_sessions" in tables:
        columns = [c["name"] for c in inspector.get_columns("recording_sessions")]
        if "node_region" in columns:
            with op.batch_alter_table("recording_sessions") as batch_op:
                batch_op.drop_column("node_region")

    if "worker_nodes" in tables:
        op.execute("DROP TABLE IF EXISTS worker_nodes;")
