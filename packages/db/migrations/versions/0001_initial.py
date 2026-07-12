"""initial schema (README section 8) + seed the TikTok platform row

Revision ID: 0001
Revises:
Create Date: 2026-01-01
"""
from alembic import op

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None


UP_STATEMENTS = [
    "CREATE EXTENSION IF NOT EXISTS pgcrypto;",
    "CREATE TYPE target_status  AS ENUM ('active', 'paused', 'error', 'not_found');",
    "CREATE TYPE session_status AS ENUM ('pending', 'claimed', 'recording', 'finalizing', 'completed', 'failed', 'orphaned');",
    "CREATE TYPE quality_pref   AS ENUM ('source', 'fhd', 'hd', 'sd');",
    """CREATE TABLE platforms (
    id            SERIAL PRIMARY KEY,
    code          TEXT UNIQUE NOT NULL,
    display_name  TEXT NOT NULL,
    adapter_class TEXT NOT NULL,
    is_enabled    BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);""",
    """CREATE TABLE targets (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    platform_id            INT NOT NULL REFERENCES platforms(id),
    external_username      TEXT NOT NULL,
    external_user_id       TEXT,
    display_name           TEXT,
    avatar_url             TEXT,
    status                 target_status NOT NULL DEFAULT 'active',
    quality_pref           quality_pref NOT NULL DEFAULT 'source',
    check_interval_seconds INT NOT NULL DEFAULT 60,
    last_checked_at        TIMESTAMPTZ,
    last_live_at           TIMESTAMPTZ,
    consecutive_failures   INT NOT NULL DEFAULT 0,
    metadata               JSONB NOT NULL DEFAULT '{}',
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (platform_id, external_username)
);""",
    """CREATE TABLE users (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email        TEXT UNIQUE NOT NULL,
    api_key_hash TEXT NOT NULL,
    role         TEXT NOT NULL DEFAULT 'owner',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);""",
    """CREATE TABLE user_targets (
    user_id   UUID NOT NULL REFERENCES users(id),
    target_id UUID NOT NULL REFERENCES targets(id),
    added_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, target_id)
);""",
    """CREATE TABLE recording_sessions (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    target_id        UUID NOT NULL REFERENCES targets(id),
    status           session_status NOT NULL DEFAULT 'pending',
    room_external_id TEXT,
    worker_id        TEXT,
    started_at       TIMESTAMPTZ,
    ended_at         TIMESTAMPTZ,
    heartbeat_at     TIMESTAMPTZ,
    quality          TEXT,
    error_message    TEXT,
    retry_count      INT NOT NULL DEFAULT 0,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);""",
    "CREATE INDEX idx_sessions_claimable ON recording_sessions (status) WHERE status = 'pending';",
    """CREATE TABLE recording_files (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id       UUID NOT NULL REFERENCES recording_sessions(id),
    storage_key      TEXT NOT NULL,
    thumbnail_key    TEXT,
    file_size_bytes  BIGINT,
    duration_seconds INT,
    resolution       TEXT,
    video_codec      TEXT,
    audio_codec      TEXT,
    format           TEXT NOT NULL DEFAULT 'mp4',
    checksum         TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);""",
    """CREATE TABLE webhooks (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id),
    target_id   UUID REFERENCES targets(id),
    url         TEXT NOT NULL,
    event_types TEXT[] NOT NULL,
    secret      TEXT NOT NULL,
    is_enabled  BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);""",
    """INSERT INTO platforms (code, display_name, adapter_class)
VALUES ('tiktok', 'TikTok', 'packages.adapters.tiktok.adapter.TikTokAdapter')
ON CONFLICT (code) DO NOTHING;""",
]

DOWN_STATEMENTS = [
    "DROP TABLE IF EXISTS webhooks;",
    "DROP TABLE IF EXISTS recording_files;",
    "DROP TABLE IF EXISTS recording_sessions;",
    "DROP TABLE IF EXISTS user_targets;",
    "DROP TABLE IF EXISTS users;",
    "DROP TABLE IF EXISTS targets;",
    "DROP TABLE IF EXISTS platforms;",
    "DROP TYPE IF EXISTS quality_pref;",
    "DROP TYPE IF EXISTS session_status;",
    "DROP TYPE IF EXISTS target_status;",
]


def upgrade() -> None:
    for stmt in UP_STATEMENTS:
        op.execute(stmt)


def downgrade() -> None:
    for stmt in DOWN_STATEMENTS:
        op.execute(stmt)
