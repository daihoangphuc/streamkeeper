"""Immutable session storage routing snapshot & webhook replay idempotency table.

Revision ID: 0029
Revises: 0028
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0029"
down_revision = "0028"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "recording_sessions" in tables:
        cols = {c["name"] for c in inspector.get_columns("recording_sessions")}
        for col_name in ("storage_mode", "storage_chat_id", "storage_bot_token"):
            if col_name not in cols:
                op.add_column("recording_sessions", sa.Column(col_name, sa.Text(), nullable=True))

    if "processed_webhook_events" not in tables:
        op.create_table(
            "processed_webhook_events",
            sa.Column("id", sa.Uuid(as_uuid=True), primary_key=True),
            sa.Column("provider", sa.Text(), nullable=False),
            sa.Column("webhook_id", sa.Text(), nullable=False),
            sa.Column("event_type", sa.Text(), nullable=True),
            sa.Column(
                "received_at",
                sa.DateTime(timezone=True),
                server_default=sa.func.now(),
                nullable=False,
            ),
            sa.UniqueConstraint("provider", "webhook_id", name="uq_processed_webhook_provider_id"),
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "processed_webhook_events" in tables:
        op.drop_table("processed_webhook_events")

    if "recording_sessions" in tables:
        cols = {c["name"] for c in inspector.get_columns("recording_sessions")}
        for col_name in ("storage_bot_token", "storage_chat_id", "storage_mode"):
            if col_name in cols:
                op.drop_column("recording_sessions", col_name)
