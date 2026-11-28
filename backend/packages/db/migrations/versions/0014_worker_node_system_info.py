"""add system_info column to worker_nodes

Revision ID: 0014
Revises: 0013
Create Date: 2026-09-05
"""
import sqlalchemy
from alembic import op

revision = "0014"
down_revision = "0013"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    inspector = sqlalchemy.inspect(conn)
    tables = inspector.get_table_names()

    if "worker_nodes" in tables:
        columns = [c["name"] for c in inspector.get_columns("worker_nodes")]
        if "system_info" not in columns:
            if conn.dialect.name == "sqlite":
                op.execute("ALTER TABLE worker_nodes ADD COLUMN system_info TEXT;")
            else:
                op.execute("ALTER TABLE worker_nodes ADD COLUMN system_info JSONB;")


def downgrade() -> None:
    conn = op.get_bind()
    inspector = sqlalchemy.inspect(conn)
    tables = inspector.get_table_names()

    if "worker_nodes" in tables:
        columns = [c["name"] for c in inspector.get_columns("worker_nodes")]
        if "system_info" in columns:
            with op.batch_alter_table("worker_nodes") as batch_op:
                batch_op.drop_column("system_info")
