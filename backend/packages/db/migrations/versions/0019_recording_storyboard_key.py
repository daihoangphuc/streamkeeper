"""add storyboard_key to recording_files (scrubbing sprite sheet)

Revision ID: 0019
Revises: 0018
Create Date: 2026-09-17
"""
import sqlalchemy as sa
from alembic import op

revision = "0019"
down_revision = "0018"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    cols = {c["name"] for c in sa.inspect(bind).get_columns("recording_files")}
    if "storyboard_key" not in cols:
        op.add_column(
            "recording_files", sa.Column("storyboard_key", sa.Text(), nullable=True)
        )


def downgrade() -> None:
    bind = op.get_bind()
    cols = {c["name"] for c in sa.inspect(bind).get_columns("recording_files")}
    if "storyboard_key" in cols:
        with op.batch_alter_table("recording_files") as batch_op:
            batch_op.drop_column("storyboard_key")
