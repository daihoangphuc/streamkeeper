"""Add worker_nodes.admin_tier; default new users to member (not owner).

Revision ID: 0037
Revises: 0036

admin_tier lets an admin pin a node's scheduling tier so node-reported
hostname/system_info can never re-tier it. The users.role server default
changes from the legacy implicit owner to member; existing rows are
untouched (bootstrap/admin creation sets role explicitly).
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0037"
down_revision = "0036"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())
    if "worker_nodes" in tables:
        existing = {col["name"] for col in inspector.get_columns("worker_nodes")}
        if "admin_tier" not in existing:
            op.add_column("worker_nodes", sa.Column("admin_tier", sa.Integer(), nullable=True))
    if "users" in tables:
        # SQLite cannot ALTER COLUMN SET DEFAULT; batch mode recreates table.
        with op.batch_alter_table("users") as batch_op:
            batch_op.alter_column(
                "role",
                existing_type=sa.Text(),
                nullable=False,
                server_default="member",
            )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())
    if "users" in tables:
        with op.batch_alter_table("users") as batch_op:
            batch_op.alter_column(
                "role",
                existing_type=sa.Text(),
                nullable=False,
                server_default="owner",
            )
    if "worker_nodes" in tables:
        existing = {col["name"] for col in inspector.get_columns("worker_nodes")}
        if "admin_tier" in existing:
            with op.batch_alter_table("worker_nodes") as batch_op:
                batch_op.drop_column("admin_tier")
