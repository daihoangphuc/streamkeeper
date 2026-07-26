"""Add state and delete tracking columns to recording_files.

Revision ID: 0010
Revises: 0009
Create Date: 2026-07-26
"""
import sqlalchemy as sa
from alembic import op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("recording_files") as batch_op:
        batch_op.add_column(sa.Column("state", sa.Text(), nullable=False, server_default="active"))
        batch_op.add_column(sa.Column("delete_progress_done", sa.Integer(), nullable=False, server_default="0"))
        batch_op.add_column(sa.Column("delete_progress_total", sa.Integer(), nullable=False, server_default="0"))
        batch_op.add_column(sa.Column("delete_error", sa.Text(), nullable=True))
        batch_op.add_column(sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("recording_files") as batch_op:
        batch_op.drop_column("deleted_at")
        batch_op.drop_column("delete_error")
        batch_op.drop_column("delete_progress_total")
        batch_op.drop_column("delete_progress_done")
        batch_op.drop_column("state")
