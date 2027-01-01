"""Add recording_files.low_variant_state / low_variant_bytes (ABR low rung).

Revision ID: 0038
Revises: 0037

NULL state = legacy recording / not queued (single-rendition playback,
unchanged). pending/ready/failed/skipped drive the gated low-rendition
transcode job; master.m3u8 is served only when state='ready'.
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0038"
down_revision = "0037"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "recording_files" not in set(inspector.get_table_names()):
        return
    existing = {col["name"] for col in inspector.get_columns("recording_files")}
    if "low_variant_state" not in existing:
        op.add_column(
            "recording_files", sa.Column("low_variant_state", sa.Text(), nullable=True)
        )
    if "low_variant_bytes" not in existing:
        op.add_column(
            "recording_files",
            sa.Column("low_variant_bytes", sa.BigInteger(), nullable=True),
        )
    indexes = {idx["name"] for idx in inspector.get_indexes("recording_files")}
    if "idx_recording_files_low_variant_state" not in indexes:
        op.create_index(
            "idx_recording_files_low_variant_state",
            "recording_files",
            ["low_variant_state"],
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "recording_files" not in set(inspector.get_table_names()):
        return
    indexes = {idx["name"] for idx in inspector.get_indexes("recording_files")}
    if "idx_recording_files_low_variant_state" in indexes:
        op.drop_index(
            "idx_recording_files_low_variant_state", table_name="recording_files"
        )
    existing = {col["name"] for col in inspector.get_columns("recording_files")}
    with op.batch_alter_table("recording_files") as batch_op:
        if "low_variant_bytes" in existing:
            batch_op.drop_column("low_variant_bytes")
        if "low_variant_state" in existing:
            batch_op.drop_column("low_variant_state")
