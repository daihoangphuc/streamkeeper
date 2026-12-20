"""Add per-user favorite flag to user_targets.

Revision ID: 0035
Revises: 0034
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0035"
down_revision = "0034"
branch_labels = None
depends_on = None

_TABLE_NAME = "user_targets"
_COLUMN_NAME = "is_favorite"


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if _TABLE_NAME not in set(inspector.get_table_names()):
        return
    existing = {col["name"] for col in inspector.get_columns(_TABLE_NAME)}
    if _COLUMN_NAME not in existing:
        op.add_column(
            _TABLE_NAME,
            sa.Column(_COLUMN_NAME, sa.Boolean(), nullable=False, server_default=sa.false()),
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if _TABLE_NAME not in set(inspector.get_table_names()):
        return
    existing = {col["name"] for col in inspector.get_columns(_TABLE_NAME)}
    if _COLUMN_NAME in existing:
        with op.batch_alter_table(_TABLE_NAME) as batch_op:
            batch_op.drop_column(_COLUMN_NAME)
