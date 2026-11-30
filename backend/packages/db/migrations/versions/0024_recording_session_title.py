"""Add nullable title column to recording_sessions for real broadcast titles.

Revision ID: 0024
Revises: 0023
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0024"
down_revision = "0023"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    cols = {c["name"] for c in sa.inspect(bind).get_columns("recording_sessions")}
    if "title" not in cols:
        op.add_column("recording_sessions", sa.Column("title", sa.Text(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    cols = {c["name"] for c in sa.inspect(bind).get_columns("recording_sessions")}
    if "title" in cols:
        with op.batch_alter_table("recording_sessions") as batch_op:
            batch_op.drop_column("title")
