"""Central configuration via environment variables (pydantic-settings).

No secrets in code -- everything is read from the environment / .env.
"""
from __future__ import annotations

from functools import lru_cache

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", extra="ignore"
    )

    # Core
    env: str = "production"
    secret_key: str = "change-me"
    database_url: str = "postgresql+asyncpg://streamkeeper:streamkeeper@postgres:5432/streamkeeper"
    db_pool_size: int = 2
    db_max_overflow: int = 3
    redis_url: str = "redis://redis:6379/0"
    default_language: str = "en"

    # Object storage (S3-compatible)
    s3_endpoint_url: str = "http://garage:3900"
    s3_region: str = "garage"
    s3_access_key: str = ""
    s3_secret_key: str = ""
    s3_bucket: str = "recordings"
    s3_presign_expiry_seconds: int = 3600

    # Storage backend: "local" (default -- save to a mounted folder, no external
    # deps) or "s3" (Garage / R2 / B2). Local URLs are HMAC-signed + expiring,
    # served same-origin by the API, so they work with plain <a>/<img> like S3.
    storage_backend: str = "local"
    local_media_root: str = "/data/media"

    # TikTok adapter
    tiktok_cookie_session: str = ""
    tiktok_proxy_pool_url: str = ""
    tiktok_managed_api_provider: str = ""
    tiktok_managed_api_key: str = ""

    # Recorder worker
    recorder_max_concurrent_sessions: int = 20
    recorder_local_scratch_dir: str = "/data/tmp"
    recorder_min_free_disk_gb: float = 10
    recorder_heartbeat_interval_seconds: int = 12
    recorder_orphan_stale_seconds: int = 90

    # Poller
    poller_max_concurrency: int = 40
    poller_default_interval_seconds: int = 60
    poller_circuit_breaker_threshold: int = 5

    # Retention & notifications
    retention_days: int = 30
    default_webhook_secret: str = ""

    @model_validator(mode="after")
    def _require_strong_secret(self) -> "Settings":
        if self.env == "production" and self.secret_key in ("", "change-me"):
            raise ValueError(
                "SECRET_KEY must be set to a strong random value in production. "
                "Generate one with: python -c \"import secrets; print(secrets.token_hex(32))\""
            )
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
