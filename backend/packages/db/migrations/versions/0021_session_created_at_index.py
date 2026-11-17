"""Index recording_sessions.created_at for the high-frequency SSE recent-session query.

Revision ID: 0021
Revises: 0020
"""
import sqlalchemy as sa
from alembic import op

revision = "0021"
down_revision = "0020"
branch_labels = None
depends_on = None

_INDEX_NAME = "ix_recording_sessions_created_at"


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "recording_sessions" not in inspector.get_table_names():
        return
    existing = {idx["name"] for idx in inspector.get_indexes("recording_sessions")}
    if _INDEX_NAME not in existing:
        # SSE broadcaster orders by created_at DESC LIMIT 300 on every poll
        # (thousands of times/day). Without this index the query degrades into a
        # full scan + sort as the session history grows on a long-lived VPS.
        op.create_index(_INDEX_NAME, "recording_sessions", ["created_at"])


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "recording_sessions" not in inspector.get_table_names():
        return
    if _INDEX_NAME in {idx["name"] for idx in inspector.get_indexes("recording_sessions")}:
        op.drop_index(_INDEX_NAME, table_name="recording_sessions")
