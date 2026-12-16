"""Add composite index on telegram_objects(file_id, state) to eliminate full-table scans on delete.

Revision ID: 0034
Revises: 0033
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0034"
down_revision = "0033"
branch_labels = None
depends_on = None

_INDEX_NAME = "ix_telegram_objects_file_id_state"
_TABLE_NAME = "telegram_objects"


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if _TABLE_NAME not in set(inspector.get_table_names()):
        return
    existing = {idx["name"] for idx in inspector.get_indexes(_TABLE_NAME)}
    if _INDEX_NAME not in existing:
        op.create_index(_INDEX_NAME, _TABLE_NAME, ["file_id", "state"])


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if _TABLE_NAME not in set(inspector.get_table_names()):
        return
    existing = {idx["name"] for idx in inspector.get_indexes(_TABLE_NAME)}
    if _INDEX_NAME in existing:
        op.drop_index(_INDEX_NAME, table_name=_TABLE_NAME)
