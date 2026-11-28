"""per-node expiring credentials for edge workers

Revision ID: 0020
Revises: 0019
"""
import sqlalchemy as sa
from alembic import op

revision = "0020"
down_revision = "0019"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "edge_node_tokens" not in inspector.get_table_names():
        op.create_table(
            "edge_node_tokens",
            sa.Column("id", sa.Uuid(as_uuid=True), primary_key=True),
            sa.Column(
                "node_id",
                sa.Uuid(as_uuid=True),
                sa.ForeignKey("worker_nodes.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("token_hash", sa.Text(), nullable=False, unique=True),
            sa.Column("scopes", sa.JSON(), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("revoked_at", sa.DateTime(timezone=True)),
            sa.Column("last_used_at", sa.DateTime(timezone=True)),
        )

    # SQLite bootstrap / compatibility startup may have created the table from
    # ORM metadata before Alembic reaches this revision. Keep the migration
    # idempotent in that case and ensure its non-model index is still present.
    indexes = {index["name"] for index in sa.inspect(bind).get_indexes("edge_node_tokens")}
    if "ix_edge_node_tokens_node_id" not in indexes:
        op.create_index("ix_edge_node_tokens_node_id", "edge_node_tokens", ["node_id"])


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "edge_node_tokens" in inspector.get_table_names():
        indexes = {index["name"] for index in inspector.get_indexes("edge_node_tokens")}
        if "ix_edge_node_tokens_node_id" in indexes:
            op.drop_index("ix_edge_node_tokens_node_id", table_name="edge_node_tokens")
        op.drop_table("edge_node_tokens")
