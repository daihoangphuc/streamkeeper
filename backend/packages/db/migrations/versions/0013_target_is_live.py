"""add is_live column to targets

Revision ID: 0013
Revises: 0012
Create Date: 2026-09-04
"""
import sqlalchemy
from alembic import op

revision = "0013"
down_revision = "0012"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    inspector = sqlalchemy.inspect(conn)
    tables = inspector.get_table_names()

    if "targets" in tables:
        columns = [c["name"] for c in inspector.get_columns("targets")]
        if "is_live" not in columns:
            if conn.dialect.name == "sqlite":
                op.execute("ALTER TABLE targets ADD COLUMN is_live BOOLEAN NOT NULL DEFAULT 0;")
            else:
                op.execute("ALTER TABLE targets ADD COLUMN is_live BOOLEAN NOT NULL DEFAULT FALSE;")


def downgrade() -> None:
    conn = op.get_bind()
    inspector = sqlalchemy.inspect(conn)
    tables = inspector.get_table_names()

    if "targets" in tables:
        columns = [c["name"] for c in inspector.get_columns("targets")]
        if "is_live" in columns:
            with op.batch_alter_table("targets") as batch_op:
                batch_op.drop_column("is_live")
