"""Ensure one final recording file per session.

Existing duplicate rows are intentionally not deleted. Deployments with
duplicates must resolve them manually before applying this migration.
"""
import sqlalchemy as sa
from alembic import op

revision = "0005"
down_revision = "0004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    duplicate = op.get_bind().execute(
        sa.text(
            "SELECT session_id FROM recording_files GROUP BY session_id "
            "HAVING COUNT(*) > 1 LIMIT 1"
        )
    ).first()
    if duplicate is not None:
        raise RuntimeError(
            "Cannot add uq_recording_files_session_id: duplicate recording_files exist. "
            "Resolve duplicate session_id rows manually, then rerun this migration."
        )
    op.create_unique_constraint(
        "uq_recording_files_session_id", "recording_files", ["session_id"]
    )


def downgrade() -> None:
    op.drop_constraint("uq_recording_files_session_id", "recording_files", type_="unique")
