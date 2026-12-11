"""Add zero-PII revoked_identities tombstones to prevent OIDC resurrection of deleted users.

Revision ID: 0033
Revises: 0032
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0033"
down_revision = "0032"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "revoked_identities" not in tables:
        op.create_table(
            "revoked_identities",
            sa.Column("id", sa.Uuid(as_uuid=True), primary_key=True),
            sa.Column("identity_hash", sa.String(64), nullable=False),
            sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("reason", sa.Text(), nullable=False, server_default="deleted"),
        )
    existing_indexes = {
        idx["name"] for idx in sa.inspect(bind).get_indexes("revoked_identities")
    }
    if "ix_revoked_identities_identity_hash" not in existing_indexes:
        op.create_index(
            "ix_revoked_identities_identity_hash",
            "revoked_identities",
            ["identity_hash"],
            unique=True,
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    tables = set(inspector.get_table_names())

    if "revoked_identities" in tables:
        existing_indexes = {
            idx["name"] for idx in inspector.get_indexes("revoked_identities")
        }
        if "ix_revoked_identities_identity_hash" in existing_indexes:
            op.drop_index("ix_revoked_identities_identity_hash", table_name="revoked_identities")
        op.drop_table("revoked_identities")
