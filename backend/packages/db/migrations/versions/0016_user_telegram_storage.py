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
    bind = op.get_bind()
    cols = {c["name"] for c in sa.inspect(bind).get_columns("users")}
    if "telegram_chat_id" not in cols:
        op.add_column("users", sa.Column("telegram_chat_id", sa.Text(), nullable=True))
    if "telegram_bot_token" not in cols:
        op.add_column("users", sa.Column("telegram_bot_token", sa.Text(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    cols = {c["name"] for c in sa.inspect(bind).get_columns("users")}
    with op.batch_alter_table("users") as batch_op:
        if "telegram_bot_token" in cols:
            batch_op.drop_column("telegram_bot_token")
        if "telegram_chat_id" in cols:
            batch_op.drop_column("telegram_chat_id")
