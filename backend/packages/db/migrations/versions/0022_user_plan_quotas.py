"""Add per-user SaaS plan_tier, max_targets_override, and plan_expires_at columns.

Revision ID: 0022
Revises: 0021
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0022"
down_revision = "0021"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in inspector.get_table_names():
        return

    cols = {c["name"] for c in inspector.get_columns("users")}
    added_plan_tier = False

    if "plan_tier" not in cols:
        op.add_column("users", sa.Column("plan_tier", sa.Text(), nullable=True))
        added_plan_tier = True
    if "max_targets_override" not in cols:
        op.add_column("users", sa.Column("max_targets_override", sa.Integer(), nullable=True))
    if "plan_expires_at" not in cols:
        op.add_column("users", sa.Column("plan_expires_at", sa.DateTime(timezone=True), nullable=True))

    if added_plan_tier:
        bind.execute(
            sa.text(
                "UPDATE users SET plan_tier = 'unlimited' "
                "WHERE plan_tier IS NULL AND LOWER(role) IN ('owner', 'admin')"
            )
        )
        bind.execute(
            sa.text(
                "UPDATE users SET plan_tier = 'free' "
                "WHERE plan_tier IS NULL"
            )
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in inspector.get_table_names():
        return

    cols = {c["name"] for c in inspector.get_columns("users")}
    to_drop = [c for c in ("plan_expires_at", "max_targets_override", "plan_tier") if c in cols]
    if not to_drop:
        return

    with op.batch_alter_table("users") as batch_op:
        for col in to_drop:
            batch_op.drop_column(col)
