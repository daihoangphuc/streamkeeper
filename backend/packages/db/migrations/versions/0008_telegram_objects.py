"""Create telegram_objects table.

Revision ID: 0008
Revises: 0007
Create Date: 2026-07-25
"""
import sqlalchemy as sa
from alembic import op

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "telegram_objects",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("storage_key", sa.Text(), nullable=False),
        sa.Column("file_id", sa.Text(), nullable=True),
        sa.Column("message_id", sa.BigInteger(), nullable=True),
        sa.Column("chat_id", sa.Text(), nullable=True),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("sha256", sa.Text(), nullable=True),
        sa.Column("content_type", sa.Text(), nullable=False),
        sa.Column("state", sa.Text(), nullable=False, server_default="pending"),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column("file_path_cache", sa.Text(), nullable=True),
        sa.Column("file_path_expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("refcount", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_telegram_objects_storage_key", "telegram_objects", ["storage_key"], unique=True)
    op.create_index("ix_telegram_objects_sha256", "telegram_objects", ["sha256"])
    op.create_index("ix_telegram_objects_state", "telegram_objects", ["state"])


def downgrade() -> None:
    op.drop_index("ix_telegram_objects_state", table_name="telegram_objects")
    op.drop_index("ix_telegram_objects_sha256", table_name="telegram_objects")
    op.drop_index("ix_telegram_objects_storage_key", table_name="telegram_objects")
    op.drop_table("telegram_objects")
