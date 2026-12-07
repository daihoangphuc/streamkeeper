"""Add open-standard S3-compatible BYOS archive columns to users table.

Revision ID: 0031
Revises: 0030
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0031"
down_revision = "0030"
branch_labels = None
depends_on = None

_COLUMNS: tuple[tuple[str, sa.types.TypeEngine], ...] = (
    ("s3_endpoint_url", sa.String(length=512)),
    ("s3_region", sa.String(length=64)),
    ("s3_bucket", sa.String(length=128)),
    ("s3_access_key_id", sa.Text()),
    ("s3_secret_access_key", sa.Text()),
    ("s3_prefix", sa.String(length=256)),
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
