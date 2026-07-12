"""convert native PG enum columns to TEXT

Native Postgres ENUM types (target_status, session_status, quality_pref) made
asyncpg bind comparison params as ``character varying``, so every query like
``WHERE status = 'active'`` failed with::

    operator does not exist: target_status = character varying

That crashed the poller on every cycle (targets never got checked, so nothing
ever recorded). We store these as TEXT instead and validate values at the API
layer (Pydantic enums in packages.core.domain).

Revision ID: 0002
Revises: 0001
Create Date: 2026-07-11
"""
from alembic import op

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


UP_STATEMENTS = [
    # The partial index predicate references status; drop then recreate it.
    "DROP INDEX IF EXISTS idx_sessions_claimable;",
    "ALTER TABLE targets ALTER COLUMN status DROP DEFAULT;",
    "ALTER TABLE targets ALTER COLUMN status TYPE text USING status::text;",
    "ALTER TABLE targets ALTER COLUMN status SET DEFAULT 'active';",
    "ALTER TABLE targets ALTER COLUMN quality_pref DROP DEFAULT;",
    "ALTER TABLE targets ALTER COLUMN quality_pref TYPE text USING quality_pref::text;",
    "ALTER TABLE targets ALTER COLUMN quality_pref SET DEFAULT 'source';",
    "ALTER TABLE recording_sessions ALTER COLUMN status DROP DEFAULT;",
    "ALTER TABLE recording_sessions ALTER COLUMN status TYPE text USING status::text;",
    "ALTER TABLE recording_sessions ALTER COLUMN status SET DEFAULT 'pending';",
    "CREATE INDEX idx_sessions_claimable ON recording_sessions (status) WHERE status = 'pending';",
    "DROP TYPE IF EXISTS target_status;",
    "DROP TYPE IF EXISTS session_status;",
    "DROP TYPE IF EXISTS quality_pref;",
]

DOWN_STATEMENTS = [
    "CREATE TYPE target_status  AS ENUM ('active', 'paused', 'error', 'not_found');",
    "CREATE TYPE session_status AS ENUM ('pending', 'claimed', 'recording', 'finalizing', 'completed', 'failed', 'orphaned');",
    "CREATE TYPE quality_pref   AS ENUM ('source', 'fhd', 'hd', 'sd');",
    "DROP INDEX IF EXISTS idx_sessions_claimable;",
    "ALTER TABLE targets ALTER COLUMN status DROP DEFAULT;",
    "ALTER TABLE targets ALTER COLUMN status TYPE target_status USING status::target_status;",
    "ALTER TABLE targets ALTER COLUMN status SET DEFAULT 'active';",
    "ALTER TABLE targets ALTER COLUMN quality_pref DROP DEFAULT;",
    "ALTER TABLE targets ALTER COLUMN quality_pref TYPE quality_pref USING quality_pref::quality_pref;",
    "ALTER TABLE targets ALTER COLUMN quality_pref SET DEFAULT 'source';",
    "ALTER TABLE recording_sessions ALTER COLUMN status DROP DEFAULT;",
    "ALTER TABLE recording_sessions ALTER COLUMN status TYPE session_status USING status::session_status;",
    "ALTER TABLE recording_sessions ALTER COLUMN status SET DEFAULT 'pending';",
    "CREATE INDEX idx_sessions_claimable ON recording_sessions (status) WHERE status = 'pending';",
]


def upgrade() -> None:
    for stmt in UP_STATEMENTS:
        op.execute(stmt)


def downgrade() -> None:
    for stmt in DOWN_STATEMENTS:
        op.execute(stmt)
