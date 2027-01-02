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
    trusted_hosts: str = "streamkeeper.loc.cc,origin.streamkeeper.loc.cc,localhost,127.0.0.1,api"
    secret_key: str = "change-me"
    database_url: str | None = None
    # Pool 3+2 (tu 4+4): SQLite chi co 1 writer, pool lon chi nhan page-cache
    # theo tung connection x 2 process (api+worker) va tranh khoa ghi.
    db_pool_size: int = 3
    db_max_overflow: int = 2
    sqlite_cache_size_kb: int = 4096
    sqlite_mmap_size_mb: int = 32
    default_language: str = "en"

    # Multi-tenant Quota & Rate Limiting (bảo vệ VPS 1GB; <= 0 = không giới hạn)
    max_targets_per_user: int = 200
    require_byos_storage_for_free: bool = False
    rate_limit_api_requests_per_minute: int = 180
    rate_limit_billing_write_per_minute: int = 10
    rate_limit_billing_webhook_per_minute: int = 45
    rate_limit_heavy_requests_per_minute: int = 30
    # Playback QoE beacon (TTFF/seek/stall/fragment duration): sampled in the
    # player, validated + rate-limited at the API, logged + Prometheus only
    # (never DB). Kill switch returns 204 silently.
    playback_qoe_enabled: bool = True
    playback_qoe_sample_rate: float = 1.0
    rate_limit_playback_qoe_per_minute: int = 30
    rate_limit_auth_failures_per_minute: int = 30
    admin_emails: str = ""
    # API-key authentication cache. The key itself is NEVER stored: only its
    # SHA-256 digest (already computed for the DB lookup) maps to a user snapshot.
    # Trade-off: revoking/rotating a key (bootstrap CLI, out of process) takes
    # up to this many seconds to take effect in a running API process. In-process
    # user mutations invalidate immediately (see auth.invalidate_api_key_cache).
    api_key_cache_ttl_seconds: float = 30.0

    # Google OAuth 2.0 / OIDC Direct Configuration
    google_client_id: str = ""

    # Billing rollout / feature flags (progressive monetization)
    # "hidden"  = hide user-facing pricing/checkout; active 7-day trial includes MP4 export by default
    # "beta"    = hidden publicly, enabled only for BILLING_BETA_EMAILS (Admin can preview /pricing)
    # "enabled" = public pricing & Polar.sh checkout enabled for all users
    billing_mode: str = "hidden"
    billing_beta_emails: str = ""
    free_trial_enforced: bool = True
    free_max_targets: int = 2
    # Self-serve ad-supported 7-day active check-in renewal when billing is hidden.
    free_checkin_enabled: bool = True
    free_checkin_days: int = 7
    free_checkin_window_days: int = 3
    # Blank/"auto" = True when billing is hidden for the user, False when billing is enabled.
    # Explicit "true"/"false" overrides the automatic policy in any billing_mode.
    free_can_export_mp4: str = ""
    # Privacy & data minimization (international / GDPR-aligned defaults)
    privacy_policy_version: str = "2026-12-12"
    # Auto-purge inactive expired non-admin Free Trial accounts (0 paid orders) after N days past expiry (<= 0 disables).
    expired_trial_purge_days: int = 30
    # Comma-separated ISO 3166-1 alpha-2 country codes blocked at API origin (defense-in-depth behind Cloudflare Edge).
    blocked_countries: str = "VN"

    # Billing / Payment Provider Framework (Polar.sh primary MoR + legacy adapters)
    billing_bank_bin: str = ""
    billing_bank_name: str = ""
    billing_bank_account: str = ""
    billing_bank_account_name: str = ""
    billing_webhook_secret: str = ""
    billing_order_ttl_seconds: int = 600
    # Polar.sh Merchant of Record (Global USD checkout + Standard Webhooks)
    polar_access_token: str = ""
    polar_webhook_secret: str = ""
    polar_sandbox: bool = False
    polar_success_url: str = ""
    polar_product_pro_monthly: str = ""
    polar_product_pro_quarterly: str = ""
    polar_product_pro_yearly: str = ""
    polar_product_studio_monthly: str = ""
    polar_product_studio_quarterly: str = ""
    polar_product_studio_yearly: str = ""
    # Shared secret proving a billing webhook was relayed from Cloudflare Queues
    # (allows extending Polar Standard Webhook timestamp window up to 24h retry TTL).
    billing_queue_relay_secret: str = ""

    # Reverse-proxy & Observability / Alerting
    trust_proxy_headers: bool = False
    # Comma-separated CIDRs of the only peers allowed to assert proxy headers
    # (CF-Connecting-IP / X-Forwarded-For / CF-IPCountry), e.g. the gateway
    # container subnet "172.18.0.0/16,127.0.0.1/32". Empty keeps the legacy
    # behaviour (any loopback/private peer). Set this to tighten.
    trusted_proxy_cidrs: str = ""
    metrics_bearer_token: str = ""
    worker_heartbeat_path: str = "/data/tmp/.worker_heartbeat"
    alert_min_free_disk_gb: float = 2.0
    alert_error_rate_threshold: int = 10
    alert_cooldown_seconds: int = 1800
    alert_telegram_chat_id: str = ""

    # Object storage (S3-compatible)
    s3_endpoint_url: str = "http://garage:3900"
    s3_region: str = "garage"
    s3_access_key: str = ""
    s3_secret_key: str = ""
    s3_bucket: str = "recordings"
    s3_presign_expiry_seconds: int = 3600

    # Optional Cloudflare R2 Free-Tier Offload (10 GB storage, $0 egress):
    # Mirrors thumbnails/storyboards, hot early HLS segments, direct exports & SQLite backups
    # alongside Telegram storage. Leave blank to disable completely with zero runtime overhead.
    r2_account_id: str = ""
    r2_endpoint_url: str = ""
    r2_access_key_id: str = ""
    r2_secret_access_key: str = ""
    r2_bucket: str = ""
    r2_offload_enabled: bool = True
    r2_offload_thumbnails: bool = True
    r2_offload_backups: bool = True
    r2_offload_early_segments: int = 2
    # Segment mirror strategy:
    #   "off"   -- never mirror HLS segments/init to R2 (serve from origin only)
    #   "early" -- legacy behavior: await mirror of the first N segments at upload
    #   "full"  -- mirror EVERY seg_*.ts/m4s + init*.mp4 in the background so edge
    #              Workers can serve any seek target from R2 (bounded by max GB).
    r2_offload_segments_mode: str = "early"
    # Hard budget for full-mode R2 segment mirroring in GB (0 = unlimited).
    # Default 2 GB leaves headroom inside the 10 GB R2 free tier for thumbnails,
    # 24h Litestream snapshots and 3d SQLite backups.
    r2_offload_full_max_gb: float = 2.0
    r2_offload_full_concurrency: int = 1
    r2_offload_full_max_attempts: int = 5
    r2_mirror_interval_seconds: float = 60.0
    r2_mirror_batch_size: int = 8
    r2_offload_exports: bool = True

    # Optional secondary S3-compatible off-site backup mirror (e.g. Backblaze B2 Free 10 GB)
    # for 3-2-1 multi-cloud disaster-recovery independence from Cloudflare/Telegram.
    b2_endpoint_url: str = ""
    b2_region: str = "auto"
    b2_access_key_id: str = ""
    b2_secret_access_key: str = ""
    b2_bucket: str = ""
    b2_offload_backups: bool = True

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
    # Ho tro pool nhieu Bot Token (cach nhau boi dau phay) de lu luan phien (Round-Robin)
    # nhan boi thong luong upload len Telegram va tranh Flood Wait khi scale nhieu luong.
    telegram_bot_tokens: str = ""
    telegram_chat_id: str = ""          # private channel id, e.g. "-1001234567890"
    # Tùy chọn sharding nhiều channel lưu trữ (cách nhau bởi dấu phẩy) để chia tải
    # khi ghi 8-10 luồng đồng thời mà không chạm trần rate-limit 1 channel.
    telegram_archive_chat_ids: str = ""
    telegram_api_base: str = "https://api.telegram.org"
    telegram_api_id: str = ""
    telegram_api_hash: str = ""
    # Admin Userbot session string (Pyrogram/Telethon) de tu dong tao channel cho User
    telegram_userbot_session: str = ""
    # Seconds between two sendDocument calls. Telegram allows ~1 msg/s per chat;
    # 1.2 leaves headroom so a burst of 400 segments does not trip 429 storms.
    # Nhip toi thieu giua hai lan sendDocument. 1.2s la qua bao thu: Telegram
    # chi that su siet o ~20 msg/phut cho CUNG mot chat khi bi 429, va client
    # nay da co lop adaptive backoff (xem telegram_client._wait_for_rate_limit).
    # 0.35s + 3 luong song song dua thong luong tu ~0.8 segment/s len ~5-8
    # segment/s ma van tu dong cham lai ngay khi Telegram tra 429 dau tien.
    telegram_min_upload_interval: float = 0.35
    # So sendDocument chay song song. Moi luong la mot ket noi httpx (pool dung
    # chung, max_connections=12 trong telegram_client.py). 4 luong + adaptive
    # pacing du tai cho 8-10 luong ghi hinh dong thoi ma van tu giam nhip khi 429.
    telegram_upload_concurrency: int = 4
    # Khi gap 429, nhip upload tu dong gian ra (x1.6, toi da 5s) roi giam dan
    # ve muc toi thieu sau moi chuoi thanh cong. Tat de quay lai nhip co dinh.
    telegram_adaptive_rate_limit: bool = True
    # Seconds between lightweight Telegram API calls (getFile, deleteMessage, getMe, etc.)
    # 0.05s (~20 req/s) is safe and does not exceed Telegram limits.
    telegram_min_api_interval: float = 0.05
    # HTTP/2 (h2) with httpx against api.telegram.org periodically triggers
    # `ConnectionInputs.RECV_WINDOW_UPDATE in state ConnectionState.CLOSED` on
    # busy streams. HTTP/1.1 keep-alive pooling avoids h2 stream-close crashes.
    telegram_http2_enabled: bool = False
    telegram_max_retries: int = 5
    telegram_request_timeout: float = 120.0
    # Circuit breaker chong treo khi Telegram flood/sap: loi he thong lien tiep
    # (transport/5xx) hoac 429 retry_after dai se mo mach theo tung bot+loai
    # thao tac, cac call sau fail-fast trong cooldown thay vi poke hang tram
    # segment. Het cooldown chi 1 probe half-open duoc qua; thanh cong dong
    # mach, that bai mo lai voi cooldown nhan doi (cap max). Tat bang env de
    # rollback tuc thi ma khong can build lai.
    telegram_circuit_breaker_enabled: bool = True
    telegram_circuit_breaker_failure_threshold: int = 3
    telegram_circuit_breaker_cooldown_seconds: float = 60.0
    telegram_circuit_breaker_max_cooldown_seconds: float = 900.0
    # 429 co retry_after lon hon nguong nay mo mach ngay (ton trong chi thi
    # cua Telegram cho toan queue cua bot do, khong chi request vua loi).
    telegram_circuit_breaker_flood_threshold_seconds: float = 60.0
    # getFile's file_path expires in roughly 1 hour. Cache it well under that.
    telegram_file_path_ttl_seconds: int = 2400
    # Mount point of the telegram-bot-api data volume inside THIS container.
    # With TELEGRAM_LOCAL=true the bot API hands out file paths relative to its
    # data dir; resolving them to absolute local paths lets /media serve bytes
    # straight from the shared volume instead of re-downloading every segment
    # over HTTP from the bot-api container -- that double proxy was burning a
    # full CPU core and adding a round trip to every single segment.
    telegram_bot_api_data_dir: str = "/var/lib/telegram-bot-api"
    # Local Bot API keeps every uploaded segment as a real file on this volume;
    # deleting a Telegram message does NOT remove it. A GC pass removes files
    # no live TelegramObject references anymore. DRY-RUN BY DEFAULT: set
    # TELEGRAM_BOT_API_GC_ENABLED=true to actually unlink files.
    # The grace period is DECOUPLED from retention_days: using retention directly
    # silently disabled GC for operators who keep recordings for years (e.g.
    # 36500 days -> cutoff before the file existed). Keep this short; it is only
    # a safety margin after a row/Telegram message has been deleted.
    telegram_bot_api_gc_enabled: bool = False
    telegram_bot_api_gc_interval_seconds: int = 3600
    telegram_bot_api_gc_grace_days: int = 7
    # Hot cache for segments pulled back from Telegram. Hard ceiling: the VPS
    # disk is small, and an unbounded cache is just a slower disk-full outage.
    # Production disk has ~118 GB free: 20 GiB keeps the opening window of
    # recent recordings on disk without risking disk-full; override via env
    # when free space is tighter.
    telegram_cache_dir: str = "/data/tg-cache"
    telegram_cache_max_gb: float = 20.0
    # After a Telegram HLS recording finalizes, warm its opening window into
    # tg_cache (bounded by the warm window + cache budget) so first playback
    # and hover seeks hit disk. Disable to skip worker-side background copies.
    telegram_post_finalize_prewarm: bool = True
    # Cap on segments prepared by post-finalize prewarm when no explicit
    # max_segments is passed (keeps 1-hour recordings from waking 60 segments on
    # the 1 GB origin at once; /playback can still request larger windows itself).
    telegram_post_finalize_prewarm_max_segments: int = 8
    # So segment dau moi phien duoc copy san vao tg_cache ngay luc upload (3 x 20s = 60s).
    telegram_early_cache_segments: int = 3
    # Copy cold local Bot API files into tg_cache only after this many requests
    # (repeat-viewer promotion) instead of on every one-off cold hit.
    telegram_cache_copy_on_repeat_min_hits: int = 2
    # Warn in logs when local Bot API volume / tg_cache exceed these thresholds (GB, 0 = off).
    telegram_bot_api_volume_warn_gb: float = 20.0
    telegram_cache_warn_gb: float = 15.0
    telegram_volume_check_interval_seconds: int = 3600
    # How many segments after the one being served to warm in the background.
    # Keep low: each prefetch is an outbound HTTPS transfer on a 1-core box.
    telegram_prefetch_segments: int = 2
    # Export MP4: so segment tai song song tu Telegram truoc khi chay ffmpeg.
    # 2 luong (tu 4): export chay trong API 256m/0.75 CPU, prewarm tranh
    # bang thong + TLS buffer voi playback; remux -c copy la IO-bound.
    export_prewarm_concurrency: int = 2
    # --- Export I/O & encode tuning (TASK 2) -------------------------------
    # true: thu muc lam viec sk-export-* uu tien RAM disk (/dev/shm, tmpfs)
    # de giam nghe Disk I/O khi remux; tu fallback ve tempdir neu khong co
    # hoac khong du cho trong. Tat de luon dung dia thuong.
    # Mac dinh -> false tren VPS 1GB: export MP4 lon vao /dev/shm (tmpfs) tieu
    # thụ RAM bang kich thuoc file, canh tranh truc tiep voi recorder/ffmpeg.
    # Doi sang dia thuong (co san trong container) de doi RAM lay I/O — lua
    # chon dung cho VPS RAM be. Dat true lai neu co nhieu RAM va it disk I/O.
    export_tmp_prefer_shm: bool = False
    # Hardware acceleration cho nhanh re-encode fallback (copy_audio=False):
    # "auto" = tu probe ffmpeg (nvenc -> qsv -> vaapi -> libx264),
    # "off" = luon libx264 superfast -threads 1, hoac ten encoder cu the.
    export_hwaccel: str = "auto"
    # Don thu muc scratch mo coi (phien da xong nhung thu muc con sot).
    scratch_sweep_interval_seconds: int = 1800
    scratch_max_age_hours: float = 6.0

    # TikTok adapter & Smart Proxy Pool / Captcha Solver
    tiktok_cookie_session: str = ""
    tiktok_proxy_pool_url: str = ""
    # Accepts a single Cloudflare Worker URL or comma-separated pool for rotation/failover.
    tiktok_worker_resolver_url: str = ""
    # Optional shared key sent via X-Resolver-Key to protect the Cloudflare Worker from public abuse.
    tiktok_worker_resolver_key: str = ""
    tiktok_managed_api_provider: str = ""
    # Extra comma-separated CDN host suffixes allowed for TikTok stream URLs
    # (e.g. ".newcdn.example"); built-in TikTok/ByteDance suffixes always apply.
    tiktok_stream_host_suffixes: str = ""
    proxy_pool_strategy: str = "least_used"
    proxy_cooldown_seconds: float = 300.0
    captcha_solver_provider: str = "none"
    captcha_solver_api_key: str = ""
    captcha_solver_webhook_url: str = ""

    # Distributed Edge Workers
    edge_node_auth_secret: str = ""
    edge_node_heartbeat_timeout_seconds: int = 45
    # require_node_auth used to UPDATE last_used_at + commit on EVERY node request,
    # amplifying writes into the same SQLite file the worker writes. Flush at most
    # once per token per this window; 0 restores the old write-every-request behaviour.
    node_token_last_used_flush_seconds: float = 60.0

    # Smol Machines Cloud Auto-Wake & Active-Recording Keepalive (opt-in via API key)
    smol_cloud_api_key: str = ""
    smol_cloud_api_url: str = "https://api.smolmachines.com"
    # Optional comma-separated machine names (empty = auto-discover all Tier-3 Smol WorkerNodes).
    smol_cloud_machines: str = ""
    smol_wake_overflow_age_seconds: float = 8.0
    smol_keepalive_interval_seconds: float = 900.0
    smol_idle_stop_seconds: float = 600.0
    smol_wake_cooldown_seconds: float = 60.0
    smol_credit_backoff_seconds: float = 3600.0

    # Recorder worker
    # RAM la tran that nhung tran do CAO HON nhieu so voi uoc luong cu.
    # Do thuc te tren VPS 1GB: 3 phien ghi song song = 143 MiB RSS tong cong,
    # tuc ~40 MiB/phien (khong phai 60-100 MiB). Voi -c copy, ffmpeg gan nhu
    # khong ton CPU (1.9% cho 3 phien). Tran that su la BANG THONG va toc do
    # upload len archive tier, khong phai RAM.
    recorder_max_concurrent_sessions: int = 8
    # Tran rieng cho phien fallback FFmpeg (~40 MiB/phien do thuc te o tren):
    # tong 8 phien chi an toan khi phan lon chay Rust transmuxer (~2-4
    # MiB/luong). Recorder worker dung semaphore theo gia tri nay (getattr
    # mac dinh 4) de 8 phien fallback cung luc khong OOM worker 448m.
    recorder_ffmpeg_max_concurrent_sessions: int = 4
    # Vong lien tiep khong tao segment moi (rendition reject/spawn 0 byte/cho
    # slot ffmpeg) truoc khi ket thuc phien an toan thay vi giu slot vo han.
    recorder_rendition_no_progress_max_rounds: int = 10
    recorder_ffmpeg_slot_wait_timeout_seconds: float = 180.0
    recorder_probe_concurrency: int = 3
    # Recorder capture engine:
    #   "auto"   (default) -- use native Rust `streamkeeper-transmuxer` daemon (~2-4 MiB/stream)
    #                         when installed, automatically falling back to FFmpeg for unsupported
    #                         codecs/encryption or when the binary is absent.
    #   "rust"             -- force native Rust transmuxer for HLS capture.
    #   "ffmpeg"           -- instant rollback to per-stream FFmpeg subprocesses.
    recorder_engine: str = "auto"
    recorder_transmuxer_bin: str = ""
    recorder_transmuxer_daemon: bool = True
    recorder_local_scratch_dir: str = "/data/tmp"
    recorder_min_free_disk_gb: float = 3
    # 30s van cho 3 nhip truoc khi cham nguong orphan 90s, nhung giam 60% so
    # luot UPDATE + fsync WAL so voi 12s.
    recorder_heartbeat_interval_seconds: int = 30
    recorder_orphan_stale_seconds: int = 90
    # Chu ky doc co stop_requested. MOT query duy nhat cho TAT CA phien dang
    # chay (xem apps/recorder_worker/main.py::_stop_watcher) thay vi moi phien
    # tu query -> O(1) thay vi O(N).
    recorder_stop_poll_seconds: float = 3.0
    # --- P3 việc số 1: ưu tiên ĐỘ NÉT khi chọn rendition -------------------
    # true (mặc định): thử luồng nét nhất trước (kể cả khi nó chỉ có trên HLS),
    #   chỉ rơi về FLV chất lượng thấp hơn khi ffprobe xác nhận luồng nét không
    #   ra byte. Lấy lại chất lượng gốc mà KHÔNG mất lớp chống bản ghi 0 byte.
    # false: quay lại hành vi cũ (FLV trước, chấp nhận mất độ nét cho chắc ăn).
    # Đây là đường lùi: đổi biến môi trường + restart, không cần build lại.
    recorder_prefer_quality: bool = True
    # Mỗi ứng viên bị loại tốn tối đa ~12s ffprobe, nên giới hạn số lần thử để
    # không kéo dài thời điểm bắt đầu ghi quá lâu (12s x N).
    recorder_max_rendition_attempts: int = 3
    # Recording output format:
    #   "hls" (default) -- ffmpeg writes MPEG-TS segments + index.m3u8 straight to
    #     the scratch dir. Seekable, crash-tolerant (a killed ffmpeg only loses the
    #     segment in flight), and needs no concat/remux pass at finalize time.
    #   "mkv" -- legacy single-Matroska-per-part path, kept purely as an instant
    #     rollback lever (flip the env var, redeploy, done).
    recording_format: str = "hls"
    # 8s segment: khoang thoi gian khoi phat va do min khi tua phu thuoc do dai
    # segment (1 segment = 1 buoc tai cua player). Upload di qua telegram-bot-api
    # local nen khong dinh flood-limit cua api.telegram.org; ceiling 18MB/segment
    # o 8s tuong duong ~18 Mbps - du an toan cho live TikTok bitrate cao (20s
    # tung tao segment 36MB khong split duoc duoi gioi han Telegram). Chi ap
    # dung cho ban ghi MOI; ban ghi cu dai hon van phat binh thuong.
    hls_segment_seconds: int = 8
    # Container format for HLS segments:
    #   "ts"   (default) -- classic MPEG-TS (.ts, HLS v3), 100% legacy-compatible.
    #   "fmp4" (opt-in)  -- CMAF fragmented MP4 (init.mp4 + .m4s, HLS v7): ~5-10%
    #                       smaller payload, native MSE playback, improved HEVC support.
    hls_container: str = "ts"

    # --- Low rendition + ABR (mang yeu) -----------------------------------
    # Transcode async 1 rung thap (~480p, ~0.95 Mbps) sau finalize, gated
    # MAC DINH TAT: chi bat sau khi benchmark tren VPS that (2 vCPU/1 GB).
    # Serve-flag la kill-switch rollback tuc thi ve index.m3u8 don rung.
    low_rendition_enabled: bool = False
    low_rendition_serve_enabled: bool = True
    low_rendition_max_duration_seconds: int = 10800
    low_rendition_maxrate_kbps: int = 850
    low_rendition_require_idle: bool = True
    low_rendition_backfill_per_day: int = 0
    low_rendition_interval_seconds: float = 120.0

    # --- Streaming upload: cat dinh dung luong scratch ---------------------
    # Truoc day toan bo stream nam tren dia cho den khi live tat moi upload:
    # dinh dung luong = (do dai live) x (so phien) -> stream 3h x 3 phien
    # ~ 12 GB tren VPS o nho, va RECORDER_MIN_FREE_DISK_GB se tu khoa khong
    # nhan phien moi. Segment .ts la BAT BIEN ngay khi ffmpeg rename tu .tmp
    # (hls_flags temp_file), nen upload duoc ngay trong luc dang ghi.
    #   stream_upload_enabled=false -> quay lai hanh vi cu, khong can build lai.
    stream_upload_enabled: bool = True
    stream_upload_interval_seconds: float = 8.0
    # Chua lai N segment moi nhat tren dia: bien an toan de khong dung vao file
    # ffmpeg vua rename xong / dang ghi .tmp.
    stream_upload_keep_tail: int = 2
    # Xoa segment khoi scratch sau khi upload thanh cong. Day chinh la thu cat
    # dinh dung luong tu ~12 GB xuong ~150 MB.
    stream_upload_delete_after: bool = True
    # Segment doc (loi vinh vien rieng file): sau K lan loi thi defer segment
    # do voi backoff mu (base -> cap) va tiep tuc segment sau, thay vi chan
    # dau hang + ghi DB failure moi tick 8s. File local KHONG bi xoa; het
    # defer/finalize se thu lai. Loi he thong (flood/circuit) khong tinh vao K.
    stream_upload_poison_max_failures: int = 3
    stream_upload_poison_defer_seconds: float = 60.0
    stream_upload_poison_max_defer_seconds: float = 1800.0
    # A segment larger than this is a red flag (a keyframe-starved source). We do
    # not fail on it, only warn -- but the ceiling matters for phase B, where the
    # archive tier has a hard per-object size limit.
    hls_max_segment_mb: int = 19

    # --- P3 việc số 2: thumbnail WebP --------------------------------------
    # "webp" (mặc định) nhẹ hơn JPG ~25-35%; "jpg" là đường lùi tức thì.
    # Ảnh .jpg cũ KHÔNG bị chuyển đổi lại: thumbnail_key lưu nguyên trong DB nên
    # bản ghi cũ vẫn hiện bình thường, chỉ bản ghi MỚI dùng .webp.
    thumbnail_format: str = "webp"
    # Nén WebP tốn CPU ~2-3 lần JPG. compression_level 4 (thay vì mặc định 6)
    # giữ CPU thấp trên VPS 1 core mà kích thước gần như không đổi.
    thumbnail_webp_quality: int = 80
    thumbnail_webp_compression_level: int = 4

    # --- P4: storyboard sprite sheet cho scrubbing preview ---------------------
    # Sinh them mot file JPEG (tile 160x90, 10 tile/hang) luc finalize de
    # /storyboard.vtt tra ve anh THAT theo thoi diem hover thay vi cung mot
    # thumbnail tinh cho ca video. Tat -> VTT tu dong roi ve kieu cu.
    # Mac dinh TAT: sprite hover-preview yeu cau mot luot ffmpeg quet TOAN BO ban
    # ghi (keyframe) o finalize. Tren VPS 1 CPU day la CPU burst lon nhat cho mot
    # tinh nang phu; VTT roi ve thumbnail tinh van hoat dong. Dat true neu thuc
    # su can preview theo thoi gian va chap nhan chi phi do.
    storyboard_enabled: bool = False
    # Tran so tile moi sheet: 250 tile -> video 3h lay mau ~43s/hang, sheet
    # 1600x2250px. Tang len anh huong truc tiep thoi gian decode cua finalize.
    # CANH BAO: interval/tiles/xy duoc "nung" vao storyboard.jpg luc finalize
    # nhung /storyboard.vtt tai tinh layout tu settings HIEN TAI. Doi 2 gia tri
    # nay sau khi da co ban ghi -> cue #xywh lech voi sprite cu (hien sai tile).
    # Chi doi khi chap nhan sprite cu sai, hoac backfill lai (xoa storyboard_key
    # de VTT roi ve thumbnail tinh).
    storyboard_max_tiles: int = 250
    storyboard_min_duration_seconds: float = 30.0
    # Decode ca ban ghi (mau = chi giai keyframe nen nhanh hon nhieu lan
    # full-decode), nhung van can tran tuyet doi: treo o day la treo slot
    # postprocess duy nhat.
    ffmpeg_storyboard_timeout_seconds: float = 600.0
    # Backend Telegram khong co file tren dia worker: neu muon van co sprite
    # sheet, dat day la goc URL cua API (vi du http://api:8000 trong compose)
    # de worker doc ban ghi HLS qua route /media da ky. Nam hoan toan trong
    # mang noi bo; segment cold van phai keo mot lan tu Telegram (bang luong
    # doc ban ghi) nen mac dinh trong = skip (VTT roi ve kieu thumbnail tinh).
    storyboard_media_base_url: str = ""

    # --- Discovery / typeahead (Add-a-target autocomplete) -----------------
    # Searching a platform while the user types is an outbound request per
    # keystroke-batch, so it is debounced client-side AND cached + capped here.
    discovery_enabled: bool = True
    discovery_min_query_length: int = 2
    discovery_max_results: int = 8
    # Seconds a query -> results answer is reused. Short enough that a creator
    # going live shows up quickly, long enough to absorb a burst of typing.
    discovery_cache_ttl_seconds: int = 90
    # Live status is a second request per profile, so only the first N results
    # get one. The rest come back with is_live=false (unknown), never a stall.
    # Set to 0 to disable the live/avatar confirm pass entirely.
    discovery_live_check_limit: int = 5
    discovery_request_timeout: float = 8.0
    # Overall cap for the confirm pass over the top-N results. Per-item calls
    # already cap themselves, but a fleet-wide stall (DNS hang, WAF) must not
    # hold the response longer than this.
    discovery_confirm_timeout_seconds: float = 4.0

    # Poller (Smart Tiered Continuous Scheduler)
    poller_max_concurrency: int = 5
    poller_default_interval_seconds: int = 60
    poller_tick_seconds: float = 10.0
    poller_max_batch_per_tick: int = 40
    poller_skip_active_sessions: bool = True
    poller_paused_interval_seconds: int = 300
    poller_tiered_enabled: bool = True
    poller_circuit_breaker_threshold: int = 5
    # Timeout cho mot luot check-live (TikTok) trong poller; poller dung
    # getattr mac dinh 30s. Du rong cho mang cham, du ngan de 1 target treo
    # khong giu slot concurrency (5) qua lau lam tre cac target khac.
    poller_check_live_timeout_seconds: float = 30.0

    # Retention & notifications
    retention_days: int = 7
    # Snapshot SQLite duoc upload moi 6h; tu xoa ban cu sau N ngay (luon giu
    # it nhat ban moi nhat). 0 = khong tu xoa.
    sqlite_backup_retention_days: int = 7
    # Delay the first SQLite backup after worker boot so a deploy/rollback does
    # not stop the worker while a multi-GB VACUUM/gzip occupies the executor.
    sqlite_backup_startup_delay_seconds: int = 300
    # TTL pruning (<= 0 disables) so SQLite never grows unbounded over months/years.
    db_prune_deleted_objects_days: int = 30
    db_prune_webhook_events_days: int = 30
    db_prune_audit_logs_days: int = 180
    postprocess_concurrency: int = 1
    finalize_queue_maxsize: int = 64
    # Dedicated coalesced deletion engine tuning (decoupled from finalize_queue)
    delete_worker_batch_size: int = 32
    delete_worker_max_objects_per_batch: int = 2000
    delete_telegram_concurrency: int = 4
    delete_wake_poll_seconds: float = 1.0
    default_webhook_secret: str = ""

    # --- Nhip cac vong lap nen -------------------------------------------
    # delete_sweeper truoc day chay MOI 5 GIAY: 17.280 lan danh thuc/ngay va
    # ~35.000 query/ngay (orphan_sweep co 3 JOIN) cho mot su kien xay ra vai
    # lan moi tuan. Xoa van cam giac tuc thi vi API day thang vao queue; sweeper
    # chi con dong vai tro tu chua lanh.
    delete_sweep_interval_seconds: float = 60.0
    # orphan_sweep chi xu ly truong hop target bi xoa GIUA luc dang ghi -> hiem.
    orphan_sweep_interval_seconds: float = 600.0
    # /system/status rebuilds host/CPU/disk/cgroup + 8 DB COUNTs on every poll
    # (~10s from the dashboard). Cache the snapshot briefly; generated_at is the
    # time of the underlying sample. 0 disables the cache.
    system_status_cache_ttl_seconds: float = 10.0
    # Nhip poll cua SSE broadcaster khi khong co phien nao active.
    # Giu 10s: vi khi khong co session, broadcaster LA nguoi duy nhat phat
    # target.went_live / session.started; tang len 20s lam tre thong bao live
    # them toi 10s. Hieu nang da duoc cai thien bang cach gop 3 snapshot query
    # vao MOT transaction (xem events.py::_snapshots_for_user), khong can doi
    # thoi gian poll.
    sse_idle_interval_seconds: float = 10.0
    # Tran subscriber SSE phia backend (gateway chi gioi han theo IP): tong
    # 64 stream, 3 stream/user (vai tab/thiet bi). Stream moi vuot tran nhan
    # 429 (theo user) / 503 (toan cuc); stream dang mo khong bi ngat.
    # <= 0 = tat tran tuong ung (duong lui khi scale len box lon hon).
    sse_max_subscribers_total: int = 64
    sse_max_subscribers_per_user: int = 3

    # --- Do tin cậy postprocess: subprocess timeout & finalize retry ---------
    # ffprobe/thumbnail la lenh nho (doc metadata, giai ma 1 frame): 60s/120s
    # la tran rat rong. Remux "-c copy" cua mot ban ghi dai van la IO-bound
    # nhung tre theo toc do dia -> 1h, dung hang voi EXPORT_JOB_MAX_RUNTIME.
    # Khong co timeout thi MOT ffmpeg treo se do bang ca hang doi postprocess
    # (postprocess_concurrency=1) ma khong co ai phan biet "cham" voi "chet".
    ffprobe_timeout_seconds: float = 60.0
    ffmpeg_thumbnail_timeout_seconds: float = 120.0
    ffmpeg_remux_timeout_seconds: float = 3600.0
    # So lan thu lai toi da truoc khi phien finalize bi danh dau "failed" o
    # vinh vien. Moi lan thu lai chi xu ly tiep nhung segment CHUA upload
    # (segment da upload state="uploaded" se duoc skip), nen mot loi tam thoi
    # (vi du Telegram 500 o segment 800/1800) khong con lam mat ban ghi.
    finalize_max_attempts: int = 5
    finalize_retry_delay_seconds: float = 30.0
    # Retry finalize durable (Dot 2): next_retry_at persist trong DB, backoff
    # mu base*2^attempt cap o max_delay, cong/tru jitter ratio; sweeper
    # backend-agnostic quet moi sweep_interval, rieng sua upload Telegram
    # giu nhip 900s. Cancel giua finalize hen lai sau cancel_delay giay.
    finalize_retry_max_delay_seconds: float = 1800.0
    finalize_retry_jitter_ratio: float = 0.25
    finalize_cancel_retry_delay_seconds: float = 45.0
    finalize_retry_sweep_interval_seconds: float = 30.0
    telegram_reconcile_interval_seconds: float = 900.0
    # Phien "finalizing" co retry_count>0 ma progress khong cap nhat trong
    # khoang nay = worker da chet giua luot thu lai -> reconcile dua lai vao
    # hang doi. Phai > finalize_retry_delay_seconds.
    finalize_retry_stale_seconds: float = 300.0
    # Tran cho viec pause vo han khi Telegram flood-limit: mot session da o
    # trang thai "finalizing" qua so gio nay (tinh tu ended_at) se bi danh dau
    # failed de nha target — neu khong, partial unique index chan poller mo
    # session moi cho target do suot thoi gian flood (co the hang chuc gio).
    finalize_max_finalizing_hours: float = 12.0
    # Khoa dedup cua FinalizeQueue duoc "touch" moi lan progress duoc ghi; chi
    # tu nhien (cho phep re-enqueue) khi KHONG co hoat dong nao trong khoang nay.
    # 3600 truoc day la hang so cung: mot stream dai hon 1h bi key het han
    # giua chung va bi finalize hai lan.
    queue_stale_key_seconds: float = 3600.0
    # Scratch cua phien "failed" o vinh vien la ban sao CUOI CUNG cua footage:
    # giu lau hon cua so thuong de kip cuu du lieu thu cong.
    scratch_failed_max_age_hours: float = 72.0
    # Ticket HMAC ngan han cho SSE stream (thay vi api key raw trong URL).
    sse_ticket_ttl_seconds: int = 300
    # Nhip vong don rac export job -- chay doc lap voi SSE subscribers.
    export_gc_interval_seconds: float = 60.0
    # Chong phinh file -wal khi co reader dai (SSE giu session lau).
    sqlite_maintenance_interval_seconds: int = 21600

    @model_validator(mode="after")
    def _require_strong_secret(self) -> Settings:
        secret_trimmed = (self.secret_key or "").strip()
        secret_lower = secret_trimmed.lower()
        is_placeholder = (
            secret_lower
            in (
                "",
                "change-me",
                "change-me-long-random",
                "secret",
                "password",
                "test-only-not-a-secret",
                "your-32-byte-hex-secret-key",
                "replace-with-32-byte-random-hex-secret",
            )
            or secret_lower.startswith(("your-", "replace-with-", "change-me"))
        )
        if self.env == "production" and (len(secret_trimmed) < 16 or is_placeholder):
            raise ValueError(
                "SECRET_KEY must be set to a strong random value (>=16 chars) in production. "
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
        rec_engine = (self.recorder_engine or "auto").strip().lower()
        if rec_engine not in ("auto", "rust", "ffmpeg"):
            raise ValueError(
                f"RECORDER_ENGINE must be 'auto', 'rust', or 'ffmpeg', got {self.recorder_engine!r}"
            )
        self.recorder_engine = rec_engine
        thumb_fmt = (self.thumbnail_format or "").strip().lower()
        if thumb_fmt in ("jpeg", ".jpg"):
            thumb_fmt = "jpg"
        if thumb_fmt in (".webp",):
            thumb_fmt = "webp"
        if thumb_fmt not in ("webp", "jpg"):
            raise ValueError(
                f"THUMBNAIL_FORMAT must be 'webp' or 'jpg', got {self.thumbnail_format!r}"
            )
        self.thumbnail_format = thumb_fmt
        if not 1 <= self.thumbnail_webp_quality <= 100:
            raise ValueError("THUMBNAIL_WEBP_QUALITY must be between 1 and 100")
        if not 0 <= self.thumbnail_webp_compression_level <= 6:
            raise ValueError("THUMBNAIL_WEBP_COMPRESSION_LEVEL must be between 0 and 6")
        if self.recorder_max_rendition_attempts < 1:
            raise ValueError("RECORDER_MAX_RENDITION_ATTEMPTS must be >= 1")
        r2_mode = (self.r2_offload_segments_mode or "early").strip().lower()
        if r2_mode not in ("off", "early", "full"):
            raise ValueError(
                f"R2_OFFLOAD_SEGMENTS_MODE must be one of 'off', 'early', 'full', got {self.r2_offload_segments_mode!r}"
            )
        self.r2_offload_segments_mode = r2_mode
        if self.r2_offload_full_max_gb < 0:
            raise ValueError("R2_OFFLOAD_FULL_MAX_GB must be >= 0 (0 = unlimited)")
        if self.r2_offload_full_concurrency < 1:
            raise ValueError("R2_OFFLOAD_FULL_CONCURRENCY must be >= 1")
        if self.r2_offload_full_max_attempts < 1:
            raise ValueError("R2_OFFLOAD_FULL_MAX_ATTEMPTS must be >= 1")
        if self.r2_mirror_interval_seconds < 1:
            raise ValueError("R2_MIRROR_INTERVAL_SECONDS must be >= 1")
        if self.r2_mirror_batch_size < 1:
            raise ValueError("R2_MIRROR_BATCH_SIZE must be >= 1")
        if self.telegram_post_finalize_prewarm_max_segments < 0:
            raise ValueError("TELEGRAM_POST_FINALIZE_PREWARM_MAX_SEGMENTS must be >= 0")
        if self.telegram_cache_copy_on_repeat_min_hits < 1:
            raise ValueError("TELEGRAM_CACHE_COPY_ON_REPEAT_MIN_HITS must be >= 1")
        if self.telegram_volume_check_interval_seconds < 1:
            raise ValueError("TELEGRAM_VOLUME_CHECK_INTERVAL_SECONDS must be >= 1")
        b_mode = (self.billing_mode or "hidden").strip().lower()
        if b_mode not in ("hidden", "beta", "enabled"):
            raise ValueError(
                f"BILLING_MODE must be one of 'hidden', 'beta', 'enabled', got {self.billing_mode!r}"
            )
        self.billing_mode = b_mode
        if self.free_max_targets < 0:
            raise ValueError("FREE_MAX_TARGETS must be >= 0")
        if not 1 <= self.free_checkin_days <= 30:
            raise ValueError("FREE_CHECKIN_DAYS must be between 1 and 30")
        if not 0 <= self.free_checkin_window_days <= self.free_checkin_days:
            raise ValueError("FREE_CHECKIN_WINDOW_DAYS must be between 0 and FREE_CHECKIN_DAYS")
        if self.expired_trial_purge_days < 0:
            raise ValueError("EXPIRED_TRIAL_PURGE_DAYS must be >= 0")
        self.privacy_policy_version = (self.privacy_policy_version or "2026-12-12").strip() or "2026-12-12"
        raw_free_mp4 = (
            ""
            if self.free_can_export_mp4 is None
            else str(self.free_can_export_mp4).strip().lower()
        )
        if raw_free_mp4 not in ("", "auto", "true", "false", "1", "0", "yes", "no"):
            raise ValueError(
                "FREE_CAN_EXPORT_MP4 must be empty/'auto' or a boolean ('true'/'false'), "
                f"got {self.free_can_export_mp4!r}"
            )
        self.free_can_export_mp4 = raw_free_mp4
        backend = (self.storage_backend or "local").strip().lower()
        # Fail-fast khi giá trị STORAGE_BACKEND không thuộc danh sách backend
        # mà get_storage() hiểu được. Truoc day mot gia tri go sai (vi du
        # "lokal") chi duoc roi vao nhanh fallback LocalStorage trong
        # packages/storage/__init__.py -- ung dung chay sai lang le: ban ghi
        # nam tren dia local trong khi nguoi van hanh tuong no da len Telegram.
        if backend not in ("local", "s3", "telegram"):
            raise ValueError(
                f"STORAGE_BACKEND must be one of 'local', 's3', 'telegram', got {self.storage_backend!r}"
            )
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
            is_public_api = not self.telegram_api_base or "api.telegram.org" in self.telegram_api_base
            if is_public_api and self.hls_max_segment_mb > 18:
                # Clamp rather than refuse: unlike the token/chat id this is a
                # value we can safely pick ourselves, and a hard failure here
                # just blocks boot on a default nobody set on purpose.
                import warnings

                warnings.warn(
                    f"HLS_MAX_SEGMENT_MB={self.hls_max_segment_mb} is above the 18 MB"
                    " ceiling required by public api.telegram.org (Bot API getFile"
                    " hard-fails above 20 MB); clamping to 18.",
                    stacklevel=2,
                )
                self.hls_max_segment_mb = 18
        return self

    @property
    def bot_tokens_pool(self) -> list[str]:
        tokens: list[str] = []
        if self.telegram_bot_tokens:
            tokens.extend([t.strip() for t in self.telegram_bot_tokens.split(",") if t.strip()])
        if self.telegram_bot_token and self.telegram_bot_token not in tokens:
            tokens.insert(0, self.telegram_bot_token)
        return tokens

    @property
    def archive_chat_ids_pool(self) -> list[str]:
        chats: list[str] = []
        if self.telegram_archive_chat_ids:
            chats.extend([c.strip() for c in self.telegram_archive_chat_ids.split(",") if c.strip()])
        primary = (self.telegram_chat_id or "").strip()
        if primary and primary not in chats:
            # Do not mix a positive personal DM chat_id into an explicit pool of
            # group/channel archive chats (-100...): extra pool bots cannot DM a
            # user who has not /start'd them and will fail with 400 chat not found.
            has_channel_pool = any(c.startswith("-") for c in chats)
            if not (has_channel_pool and not primary.startswith("-")):
                chats.insert(0, primary)
        return chats

    @property
    def admin_emails_set(self) -> set[str]:
        return {e.strip().lower() for e in self.admin_emails.split(",") if e.strip()}

    @property
    def normalized_billing_mode(self) -> str:
        raw = (getattr(self, "billing_mode", None) or "hidden").strip().lower()
        return raw if raw in ("hidden", "beta", "enabled") else "hidden"

    @property
    def billing_beta_emails_set(self) -> set[str]:
        raw = getattr(self, "billing_beta_emails", "") or ""
        return {e.strip().lower() for e in raw.split(",") if e.strip()}

    @property
    def free_can_export_mp4_override(self) -> bool | None:
        raw = getattr(self, "free_can_export_mp4", "")
        if isinstance(raw, bool):
            return raw
        if raw is None:
            return None
        val = str(raw).strip().lower()
        if val in ("", "auto"):
            return None
        if val in ("true", "1", "yes"):
            return True
        if val in ("false", "0", "no"):
            return False
        return None


@lru_cache
def get_settings() -> Settings:
    return Settings()
