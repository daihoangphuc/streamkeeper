"""Prevent concurrent active sessions for a target on PostgreSQL and SQLite."""
import sqlalchemy as sa
from alembic import op

revision = "0006"
down_revision = "0005"
branch_labels = None
depends_on = None

_ACTIVE = "('pending', 'claimed', 'recording', 'finalizing')"


def upgrade() -> None:
    duplicate = op.get_bind().execute(
        sa.text(
            "SELECT target_id FROM recording_sessions "
            f"WHERE status IN {_ACTIVE} GROUP BY target_id HAVING COUNT(*) > 1 LIMIT 1"
        )
    ).first()
    if duplicate is not None:
        raise RuntimeError(
            "Cannot add uq_recording_sessions_active_target: duplicate active sessions exist. "
            "Resolve them manually, then rerun this migration."
        )
    op.execute(
        "CREATE UNIQUE INDEX uq_recording_sessions_active_target "
        "ON recording_sessions (target_id) "
        f"WHERE status IN {_ACTIVE}"
    )


def downgrade() -> None:
    op.drop_index("uq_recording_sessions_active_target", table_name="recording_sessions")
