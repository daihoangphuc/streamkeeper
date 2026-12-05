"""Add composite indexes for billing, sessions, recording windows, and audit logs.

Revision ID: 0030
Revises: 0029
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0030"
down_revision = "0029"
branch_labels = None
depends_on = None

_INDEXES: tuple[tuple[str, str, list[str]], ...] = (
    ("ix_payment_orders_user_created", "payment_orders", ["user_id", "created_at"]),
    ("ix_payment_orders_status_expires", "payment_orders", ["status", "expires_at"]),
    ("idx_recording_sessions_target_created", "recording_sessions", ["target_id", "created_at"]),
    ("idx_urw_recording_file_id", "user_recording_windows", ["recording_file_id"]),
    ("ix_audit_logs_user_created", "audit_logs", ["user_id", "created_at"]),
)


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())
    for idx_name, table_name, columns in _INDEXES:
        if table_name not in tables:
            continue
        existing = {idx["name"] for idx in inspector.get_indexes(table_name)}
        if idx_name not in existing:
            op.create_index(idx_name, table_name, columns)


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())
    for idx_name, table_name, _columns in reversed(_INDEXES):
        if table_name not in tables:
            continue
        existing = {idx["name"] for idx in inspector.get_indexes(table_name)}
        if idx_name in existing:
            op.drop_index(idx_name, table_name=table_name)
