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
    api_internal_port: int = 8000
    secret_key: str = "change-me"
    database_url: str | None = None
    db_pool_size: int = 1
    db_max_overflow: int = 1
    default_language: str = "en"

    # Object storage (S3-compatible)
    s3_endpoint_url: str = "http://garage:3900"
    s3_region: str = "garage"
    s3_access_key: str = ""
    s3_secret_key: str = ""
    s3_bucket: str = "recordings"
    s3_presign_expiry_seconds: int = 3600

    # Storage backend: "local" (default -- save to a mounted folder, no external
    # deps), "s3" (Garage / R2 / B2), or "telegram" (private channel as the cold
    # archive tier -- see README section "Telegram storage").
    storage_backend: str = "local"
    local_media_root: str = "/data/media"

    # --- Telegram Bot storage backend -------------------------------------
    # A recording is stored as one Telegram document per HLS segment. This is
    # only viable because the public Bot API caps *downloads* (getFile) at
    # 20 MB -- uploads allow 50 MB, but a 45 MB object would be write-only.
    # HLS_MAX_SEGMENT_MB is therefore enforced (not just warned about) when
    # this backend is active. See _require_strong_secret below.
    telegram_bot_token: str = ""
    telegram_chat_id: str = ""          # private channel id, e.g. "-1001234567890"
    telegram_api_base: str = "https://api.telegram.org"
    # Seconds between two sendDocument calls. Telegram allows ~1 msg/s per chat;
    # 1.2 leaves headroom so a burst of 400 segments does not trip 429 storms.
    telegram_min_upload_interval: float = 1.2
    # Seconds between lightweight Telegram API calls (getFile, deleteMessage, getMe, etc.)
    # 0.05s (~20 req/s) is safe and does not exceed Telegram limits.
    telegram_min_api_interval: float = 0.05
    telegram_max_retries: int = 5
    telegram_request_timeout: float = 120.0
    # getFile's file_path expires in roughly 1 hour. Cache it well under that.
    telegram_file_path_ttl_seconds: int = 2400
    # Hot cache for segments pulled back from Telegram. Hard ceiling: the VPS
    # disk is small, and an unbounded cache is just a slower disk-full outage.
    telegram_cache_dir: str = "/data/tg-cache"
    telegram_cache_max_gb: float = 2.0
    # How many segments after the one being served to warm in the background.
    # Keep low: each prefetch is an outbound HTTPS transfer on a 1-core box.
    telegram_prefetch_segments: int = 3

    # TikTok adapter
    tiktok_cookie_session: str = ""
    tiktok_proxy_pool_url: str = ""
    tiktok_managed_api_provider: str = ""
    tiktok_managed_api_key: str = ""

    # Recorder worker
    recorder_max_concurrent_sessions: int = 1
    recorder_local_scratch_dir: str = "/data/tmp"
    recorder_min_free_disk_gb: float = 3
    recorder_heartbeat_interval_seconds: int = 12
    recorder_orphan_stale_seconds: int = 90
    # Recording output format:
    #   "hls" (default) -- ffmpeg writes MPEG-TS segments + index.m3u8 straight to
    #     the scratch dir. Seekable, crash-tolerant (a killed ffmpeg only loses the
    #     segment in flight), and needs no concat/remux pass at finalize time.
    #   "mkv" -- legacy single-Matroska-per-part path, kept purely as an instant
    #     rollback lever (flip the env var, redeploy, done).
    recording_format: str = "hls"
    hls_segment_seconds: int = 20
    # A segment larger than this is a red flag (a keyframe-starved source). We do
    # not fail on it, only warn -- but the ceiling matters for phase B, where the
    # archive tier has a hard per-object size limit.
    hls_max_segment_mb: int = 19

    # --- Discovery / typeahead (Add-a-target autocomplete) -----------------
    # Searching a platform while the user types is an outbound request per
    # keystroke-batch, so it is debounced client-side AND cached + capped here.
    discovery_enabled: bool = True
    discovery_min_query_length: int = 2
    discovery_max_results: int = 8
    # Seconds a query -> results answer is reused. Short enough that a creator
    # going live shows up quickly, long enough to absorb a burst of typing.
    discovery_cache_ttl_seconds: int = 45
    # Live status is a second request per profile, so only the first N results
    # get one. The rest come back with is_live=false (unknown), never a stall.
    discovery_live_check_limit: int = 5
    discovery_request_timeout: float = 8.0

    # Poller
    poller_max_concurrency: int = 3
    poller_default_interval_seconds: int = 10
    poller_circuit_breaker_threshold: int = 5

    # Retention & notifications
    retention_days: int = 7
    postprocess_concurrency: int = 1
    finalize_queue_maxsize: int = 32
    default_webhook_secret: str = ""

    @model_validator(mode="after")
    def _require_strong_secret(self) -> Settings:
        if self.env == "production" and self.secret_key in ("", "change-me"):
            raise ValueError(
                "SECRET_KEY must be set to a strong random value in production. "
                "Generate one with: python -c \"import secrets; print(secrets.token_hex(32))\""
            )
        if self.env == "production" and not self.database_url:
            raise ValueError("DATABASE_URL must be set in production")
        fmt = (self.recording_format or "").strip().lower()
        if fmt not in ("hls", "mkv"):
            raise ValueError(
                f"RECORDING_FORMAT must be 'hls' or 'mkv', got {self.recording_format!r}"
            )
        self.recording_format = fmt
        backend = (self.storage_backend or "local").strip().lower()
        self.storage_backend = backend
        if backend == "telegram":
            if not self.telegram_bot_token:
                raise ValueError("TELEGRAM_BOT_TOKEN is required when STORAGE_BACKEND=telegram")
            if not self.telegram_chat_id:
                raise ValueError("TELEGRAM_CHAT_ID is required when STORAGE_BACKEND=telegram")
            if self.recording_format != "hls":
                # A single multi-GB .mp4 cannot be fetched back through the Bot
                # API at all (20 MB getFile ceiling). Refuse at boot rather than
                # produce an archive nobody can ever play.
                raise ValueError(
                    "STORAGE_BACKEND=telegram requires RECORDING_FORMAT=hls: the Bot API"
                    " cannot serve a single large file back (getFile caps at 20 MB)"
                )
            if not 2 <= self.hls_segment_seconds <= 30:
                raise ValueError("HLS_SEGMENT_SECONDS must be between 2 and 30")
            if self.hls_max_segment_mb > 18:
                # Clamp rather than refuse: unlike the token/chat id this is a
                # value we can safely pick ourselves, and a hard failure here
                # just blocks boot on a default nobody set on purpose.
                import warnings

                warnings.warn(
                    f"HLS_MAX_SEGMENT_MB={self.hls_max_segment_mb} is above the 18 MB"
                    " ceiling required by STORAGE_BACKEND=telegram (Bot API getFile"
                    " hard-fails above 20 MB); clamping to 18.",
                    stacklevel=2,
                )
                self.hls_max_segment_mb = 18
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
