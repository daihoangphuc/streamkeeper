"""multi_tenant_isolation: add user_recordings table and UserTarget custom settings

Revision ID: 0017
Revises: 0016
Create Date: 2026-09-10
"""
import sqlalchemy as sa
from alembic import op

revision = "0017"
down_revision = "0016"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 1. Add per-user monitoring settings to user_targets
    with op.batch_alter_table("user_targets") as batch_op:
        batch_op.add_column(
            sa.Column("status", sa.Text(), nullable=False, server_default="active")
        )
        batch_op.add_column(
            sa.Column("quality_pref", sa.Text(), nullable=False, server_default="source")
        )
        batch_op.add_column(
            sa.Column("check_interval_seconds", sa.Integer(), nullable=False, server_default="60")
        )

    # 2. Create user_recordings table
    op.create_table(
        "user_recordings",
        sa.Column("user_id", sa.Uuid(as_uuid=True), sa.ForeignKey("users.id"), primary_key=True),
        sa.Column(
            "recording_file_id",
            sa.Uuid(as_uuid=True),
            sa.ForeignKey("recording_files.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
    )
    op.create_index(
        "ix_user_recordings_user_id", "user_recordings", ["user_id"]
    )
    op.create_index(
        "ix_user_recordings_recording_file_id", "user_recordings", ["recording_file_id"]
    )

    # 3. Backfill user_recordings for existing recordings based on user_targets
    conn = op.get_bind()
    dialect = conn.dialect.name
    if dialect == "sqlite":
        conn.execute(
            sa.text(
                """
                INSERT OR IGNORE INTO user_recordings (user_id, recording_file_id, created_at)
                SELECT ut.user_id, rf.id, rf.created_at
                FROM recording_files rf
                JOIN recording_sessions rs ON rs.id = rf.session_id
                JOIN targets t ON t.id = rs.target_id
                JOIN user_targets ut ON ut.target_id = t.id
                WHERE rf.state != 'deleted'
                """
            )
        )
    else:
        conn.execute(
            sa.text(
                """
                INSERT INTO user_recordings (user_id, recording_file_id, created_at)
                SELECT ut.user_id, rf.id, rf.created_at
                FROM recording_files rf
                JOIN recording_sessions rs ON rs.id = rf.session_id
                JOIN targets t ON t.id = rs.target_id
                JOIN user_targets ut ON ut.target_id = t.id
                WHERE rf.state != 'deleted'
                ON CONFLICT DO NOTHING
                """
            )
        )


def downgrade() -> None:
    op.drop_table("user_recordings")
    with op.batch_alter_table("user_targets") as batch_op:
        batch_op.drop_column("check_interval_seconds")
        batch_op.drop_column("quality_pref")
        batch_op.drop_column("status")
