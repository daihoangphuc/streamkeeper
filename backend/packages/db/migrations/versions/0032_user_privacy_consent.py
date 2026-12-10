"""Add PDPL privacy consent audit columns to users table.

Revision ID: 0032
Revises: 0031
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0032"
down_revision = "0031"
branch_labels = None
depends_on = None

_COLUMNS: tuple[tuple[str, sa.types.TypeEngine], ...] = (
    ("privacy_consent_at", sa.DateTime(timezone=True)),
    ("privacy_policy_version", sa.Text()),
)


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in set(inspector.get_table_names()):
        return
    existing = {col["name"] for col in inspector.get_columns("users")}
    for col_name, col_type in _COLUMNS:
        if col_name not in existing:
            op.add_column("users", sa.Column(col_name, col_type, nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "users" not in set(inspector.get_table_names()):
        return
    existing = {col["name"] for col in inspector.get_columns("users")}
    for col_name, _col_type in reversed(_COLUMNS):
        if col_name in existing:
            op.drop_column("users", col_name)
