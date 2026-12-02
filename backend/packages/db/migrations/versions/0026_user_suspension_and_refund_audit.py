"""Add user suspension fields and payment_orders subscription/refund audit columns.

Revision ID: 0026
Revises: 0025
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0026"
down_revision = "0025"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)

    user_cols = {c["name"] for c in inspector.get_columns("users")}
    if "is_suspended" not in user_cols:
        op.add_column(
            "users",
            sa.Column("is_suspended", sa.Boolean(), nullable=False, server_default=sa.false()),
        )
    if "suspended_reason" not in user_cols:
        op.add_column("users", sa.Column("suspended_reason", sa.Text(), nullable=True))

    po_cols = {c["name"] for c in inspector.get_columns("payment_orders")}
    if "polar_subscription_id" not in po_cols:
        op.add_column("payment_orders", sa.Column("polar_subscription_id", sa.Text(), nullable=True))
    if "refunded_at" not in po_cols:
        op.add_column(
            "payment_orders",
            sa.Column("refunded_at", sa.DateTime(timezone=True), nullable=True),
        )
    if "refund_reason" not in po_cols:
        op.add_column("payment_orders", sa.Column("refund_reason", sa.Text(), nullable=True))

    po_indexes = {idx["name"] for idx in inspector.get_indexes("payment_orders")}
    if "ix_payment_orders_polar_subscription_id" not in po_indexes:
        op.create_index(
            "ix_payment_orders_polar_subscription_id",
            "payment_orders",
            ["polar_subscription_id"],
            unique=False,
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)

    po_indexes = {idx["name"] for idx in inspector.get_indexes("payment_orders")}
    if "ix_payment_orders_polar_subscription_id" in po_indexes:
        op.drop_index("ix_payment_orders_polar_subscription_id", table_name="payment_orders")

    po_cols = {c["name"] for c in inspector.get_columns("payment_orders")}
    with op.batch_alter_table("payment_orders") as batch_op:
        for col in ("refund_reason", "refunded_at", "polar_subscription_id"):
            if col in po_cols:
                batch_op.drop_column(col)

    user_cols = {c["name"] for c in inspector.get_columns("users")}
    with op.batch_alter_table("users") as batch_op:
        for col in ("suspended_reason", "is_suspended"):
            if col in user_cols:
                batch_op.drop_column(col)
