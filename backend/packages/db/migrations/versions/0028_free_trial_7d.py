"""Convert permanent Free tier to 7-day Free Trial and index users.plan_expires_at.

Revision ID: 0028
Revises: 0027
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import sqlalchemy as sa
from alembic import op

revision = "0028"
down_revision = "0027"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())
    if "users" not in tables:
        return

    cols = {c["name"] for c in inspector.get_columns("users")}
    if "plan_expires_at" in cols and "plan_tier" in cols:
        trial_end = datetime.now(timezone.utc) + timedelta(days=7)
        users_tbl = sa.table(
            "users",
            sa.column("plan_tier", sa.Text()),
            sa.column("plan_expires_at", sa.DateTime(timezone=True)),
            sa.column("role", sa.Text()),
        )
        bind.execute(
            users_tbl.update()
            .where(
                sa.or_(
                    users_tbl.c.plan_tier.is_(None),
                    sa.func.lower(users_tbl.c.plan_tier) == "free",
                ),
                users_tbl.c.plan_expires_at.is_(None),
                sa.func.lower(sa.func.coalesce(users_tbl.c.role, "member")).notin_(
                    ["owner", "admin"]
                ),
            )
            .values(plan_tier="free", plan_expires_at=trial_end)
        )

    if "plan_expires_at" in cols:
        existing_idx = {idx["name"] for idx in inspector.get_indexes("users")}
        if "ix_users_plan_expires_at" not in existing_idx:
            op.create_index("ix_users_plan_expires_at", "users", ["plan_expires_at"])


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in set(inspector.get_table_names()):
        return
    existing_idx = {idx["name"] for idx in inspector.get_indexes("users")}
    if "ix_users_plan_expires_at" in existing_idx:
        op.drop_index("ix_users_plan_expires_at", table_name="users")
