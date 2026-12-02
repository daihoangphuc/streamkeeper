"""Add composite & partial performance indexes for hot recordings, sessions, and live-target queries.

Revision ID: 0027
Revises: 0026
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0027"
down_revision = "0026"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "recording_files" in tables:
        rf_idx = {idx["name"] for idx in inspector.get_indexes("recording_files")}
        if "idx_recording_files_state_created_at" not in rf_idx:
            op.create_index(
                "idx_recording_files_state_created_at",
                "recording_files",
                ["state", "created_at"],
            )

    if "recording_sessions" in tables:
        rs_idx = {idx["name"] for idx in inspector.get_indexes("recording_sessions")}
        if "idx_recording_sessions_worker_status" not in rs_idx:
            op.create_index(
                "idx_recording_sessions_worker_status",
                "recording_sessions",
                ["worker_id", "status"],
            )

    if "targets" in tables:
        t_idx = {idx["name"] for idx in inspector.get_indexes("targets")}
        if "idx_targets_is_live" not in t_idx:
            op.create_index(
                "idx_targets_is_live",
                "targets",
                ["is_live"],
                postgresql_where=sa.text("is_live IS TRUE"),
                sqlite_where=sa.text("is_live = 1"),
            )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "targets" in tables:
        t_idx = {idx["name"] for idx in inspector.get_indexes("targets")}
        if "idx_targets_is_live" in t_idx:
            op.drop_index("idx_targets_is_live", table_name="targets")

    if "recording_sessions" in tables:
        rs_idx = {idx["name"] for idx in inspector.get_indexes("recording_sessions")}
        if "idx_recording_sessions_worker_status" in rs_idx:
            op.drop_index("idx_recording_sessions_worker_status", table_name="recording_sessions")

    if "recording_files" in tables:
        rf_idx = {idx["name"] for idx in inspector.get_indexes("recording_files")}
        if "idx_recording_files_state_created_at" in rf_idx:
            op.drop_index("idx_recording_files_state_created_at", table_name="recording_files")
