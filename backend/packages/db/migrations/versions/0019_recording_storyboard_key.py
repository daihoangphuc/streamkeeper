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
    op.add_column(
        "recording_files", sa.Column("storyboard_key", sa.Text(), nullable=True)
    )


def downgrade() -> None:
    op.drop_column("recording_files", "storyboard_key")
