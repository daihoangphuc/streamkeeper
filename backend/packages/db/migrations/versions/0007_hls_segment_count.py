"""Track how many .ts segments back an HLS recording.

The media kind itself reuses the existing recording_files.format column
("mp4" | "hls"), so no data migration is needed: every existing row is already
"mp4" and keeps playing through the legacy path.
"""
import sqlalchemy as sa
from alembic import op

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "recording_files",
        sa.Column("segment_count", sa.Integer(), nullable=False, server_default="0"),
    )


def downgrade() -> None:
    op.drop_column("recording_files", "segment_count")
