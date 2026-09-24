"""add telegram_chat_id and telegram_bot_token to users table

Revision ID: 0016
Revises: 0015
Create Date: 2026-09-10
"""
import sqlalchemy as sa
from alembic import op

revision = "0016"
down_revision = "0015"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("users", sa.Column("telegram_chat_id", sa.Text(), nullable=True))
    op.add_column("users", sa.Column("telegram_bot_token", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "telegram_bot_token")
    op.drop_column("users", "telegram_chat_id")
