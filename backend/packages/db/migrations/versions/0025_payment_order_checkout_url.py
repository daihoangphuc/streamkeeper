"""Add nullable checkout_url column to payment_orders for Polar.sh hosted checkouts.

Revision ID: 0025
Revises: 0024
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0025"
down_revision = "0024"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    cols = {c["name"] for c in sa.inspect(bind).get_columns("payment_orders")}
    if "checkout_url" not in cols:
        op.add_column("payment_orders", sa.Column("checkout_url", sa.Text(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    cols = {c["name"] for c in sa.inspect(bind).get_columns("payment_orders")}
    if "checkout_url" in cols:
        with op.batch_alter_table("payment_orders") as batch_op:
            batch_op.drop_column("checkout_url")
