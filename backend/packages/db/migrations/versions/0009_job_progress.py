"""Add job progress tracking columns to recording_sessions.

Revision ID: 0009
Revises: 0008
Create Date: 2026-07-26
"""
import sqlalchemy as sa
from alembic import op

revision = "0009"
down_revision = "0008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("recording_sessions") as batch_op:
        batch_op.add_column(sa.Column("phase", sa.Text(), nullable=True))
        batch_op.add_column(sa.Column("progress_done", sa.Integer(), nullable=False, server_default="0"))
        batch_op.add_column(sa.Column("progress_total", sa.Integer(), nullable=False, server_default="0"))
        batch_op.add_column(sa.Column("progress_bytes_done", sa.BigInteger(), nullable=False, server_default="0"))
        batch_op.add_column(sa.Column("progress_bytes_total", sa.BigInteger(), nullable=False, server_default="0"))
        batch_op.add_column(sa.Column("progress_updated_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("recording_sessions") as batch_op:
        batch_op.drop_column("progress_updated_at")
        batch_op.drop_column("progress_bytes_total")
        batch_op.drop_column("progress_bytes_done")
        batch_op.drop_column("progress_total")
        batch_op.drop_column("progress_done")
        batch_op.drop_column("phase")
