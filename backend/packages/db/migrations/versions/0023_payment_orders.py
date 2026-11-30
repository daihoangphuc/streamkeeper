"""Create payment_orders table for provider-agnostic billing framework.

Revision ID: 0023
Revises: 0022
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0023"
down_revision = "0022"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "payment_orders" in inspector.get_table_names():
        existing_idx = {i["name"] for i in inspector.get_indexes("payment_orders")}
        if "ix_payment_orders_provider_tx_id" not in existing_idx:
            op.create_index(
                "ix_payment_orders_provider_tx_id",
                "payment_orders",
                ["provider_tx_id"],
                unique=True,
            )
        return

    op.create_table(
        "payment_orders",
        sa.Column("id", sa.Uuid(as_uuid=True), primary_key=True),
        sa.Column("order_code", sa.Text(), nullable=False, unique=True),
        sa.Column(
            "user_id",
            sa.Uuid(as_uuid=True),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("plan_tier", sa.Text(), nullable=False),
        sa.Column("billing_cycle", sa.Text(), nullable=False, server_default="monthly"),
        sa.Column("amount_vnd", sa.Integer(), nullable=False),
        sa.Column("currency", sa.Text(), nullable=False, server_default="VND"),
        sa.Column("duration_days", sa.Integer(), nullable=False, server_default="30"),
        sa.Column("status", sa.Text(), nullable=False, server_default="pending"),
        sa.Column("provider", sa.Text(), nullable=False, server_default="manual_vietqr"),
        sa.Column("provider_tx_id", sa.Text(), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("paid_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_payment_orders_order_code", "payment_orders", ["order_code"], unique=True)
    op.create_index("ix_payment_orders_user_id", "payment_orders", ["user_id"])
    op.create_index("ix_payment_orders_status", "payment_orders", ["status"])
    op.create_index("ix_payment_orders_provider_tx_id", "payment_orders", ["provider_tx_id"], unique=True)


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "payment_orders" in inspector.get_table_names():
        op.drop_table("payment_orders")
