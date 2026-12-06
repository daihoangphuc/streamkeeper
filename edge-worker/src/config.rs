//! Environment configuration, hardware-aware slot detection, and shared constants.
//!
//! Designed to run completely standalone with only `MASTER_API_URL` and
//! `WORKER_AUTH_TOKEN` — zero dependency on backend DB or `SECRET_KEY`.

use std::env;
use std::path::PathBuf;
use std::time::Duration;

use sysinfo::{MemoryRefreshKind, RefreshKind, System};
use uuid::Uuid;

/// Agent version reported to the Master Control Plane in `/register` & telemetry.
pub const AGENT_VERSION: &str = "2.0.0-rust";

/// Maximum Telegram FloodWait pause duration honoured before resuming uploads (1 hour).
pub const FLOOD_MAX_RESPECT_SECONDS: f64 = 3600.0;

/// Fallback FloodWait pause when Master returns HTTP 429 without a valid `retry_after`.
pub const FLOOD_DEFAULT_PAUSE_SECONDS: f64 = 300.0;

/// Maximum retention age for unuploaded scratch footage before automatic reclaim (24 hours).
pub const RETAINED_MAX_AGE_SECONDS: f64 = 24.0 * 3600.0;

/// Consecutive failed FFmpeg spawns before giving up on a recording session.
pub const MAX_FAILED_SPAWNS: usize = 6;

/// Watchdog timeout (seconds) when FFmpeg produces no new `.ts` segments.
pub const NO_DATA_WATCHDOG_SECONDS: f64 = 90.0;

/// Interval (seconds) between retained-footage sweeper scans.
pub const RETAINED_SWEEPER_INTERVAL_SECS: u64 = 120;

/// Maximum bytes read from external TikTok HTML responses (prevents OOM DoS).
pub const MAX_HTML_BODY_BYTES: usize = 512 * 1024;

/// Maximum bytes read from small JSON API responses (Master / Resolver / TikTok).
pub const MAX_JSON_BODY_BYTES: usize = 2 * 1024 * 1024;

/// Browser User-Agent used for TikTok direct APIs and FFmpeg live ingestion.
pub const BROWSER_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) \
    AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/// Browser User-Agent used for distributed MP4 export remuxing.
pub const EXPORT_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) \
    AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

/// Validated runtime configuration for an Edge Worker node.
#[derive(Debug, Clone)]
pub struct EdgeConfig {
    pub master_api_url: String,
    pub worker_auth_token: String,
    pub node_name: String,
    pub node_region: String,
    pub max_concurrent_slots: usize,
    pub scratch_dir: PathBuf,
    pub heartbeat_interval: Duration,
    pub claim_poll_interval: Duration,
    pub hls_segment_seconds: u32,
    pub resolver_url: String,
    pub resolver_key: String,
    pub has_local_resolver_url: bool,
    pub enable_distributed_export: bool,
    pub sweeper_interval: Duration,
}

impl EdgeConfig {
    /// Load configuration from process environment variables with safe defaults.
    pub fn from_env() -> Self {
        Self::from_lookup(|key| env::var(key).ok())
    }

    /// Load configuration from a custom key-value lookup (used by unit tests).
    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let master_api_url = lookup("MASTER_API_URL")
            .map(|v| v.trim().trim_end_matches('/').to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "http://localhost:9000".to_owned());

        let worker_auth_token = lookup("WORKER_AUTH_TOKEN")
            .map(|v| v.trim().to_owned())
            .unwrap_or_default();

        let node_name = lookup("NODE_NAME")
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(default_node_name);

        let node_region = lookup("NODE_REGION")
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "default".to_owned());

        let max_concurrent_slots = lookup("MAX_CONCURRENT_SLOTS")
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&n| n > 0)
            .unwrap_or_else(detect_safe_default_slots);

        let scratch_dir = lookup("SCRATCH_DIR")
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(default_scratch_dir);

        let heartbeat_secs = lookup("HEARTBEAT_INTERVAL")
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&n| n > 0)
            .unwrap_or(10);

        let claim_poll_secs = lookup("CLAIM_POLL_INTERVAL")
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| v.clamp(0.1, 60.0))
            .unwrap_or(1.5);

        let hls_segment_seconds = lookup("HLS_SEGMENT_SECONDS")
            .and_then(|v| v.trim().parse::<i64>().ok())
            .map(|v| v.clamp(2, 30) as u32)
            .unwrap_or(10);

        let resolver_url = lookup("TIKTOK_WORKER_RESOLVER_URL")
            .map(|v| v.trim().to_owned())
            .unwrap_or_default();

        let resolver_key = lookup("TIKTOK_WORKER_RESOLVER_KEY")
            .map(|v| v.trim().to_owned())
            .unwrap_or_default();

        let enable_distributed_export = lookup("ENABLE_DISTRIBUTED_EXPORT")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);

        let has_local_resolver_url = !resolver_url.is_empty();

        Self {
            master_api_url,
            worker_auth_token,
            node_name,
            node_region,
            max_concurrent_slots,
            scratch_dir,
            heartbeat_interval: Duration::from_secs(heartbeat_secs),
            claim_poll_interval: Duration::from_secs_f64(claim_poll_secs),
            hls_segment_seconds,
            resolver_url,
            resolver_key,
            has_local_resolver_url,
            enable_distributed_export,
            sweeper_interval: Duration::from_secs(RETAINED_SWEEPER_INTERVAL_SECS),
        }
    }
}

/// Calculate safe concurrent recording slots based on host physical RAM to avoid OOM.
pub fn detect_safe_default_slots() -> usize {
    let sys = System::new_with_specifics(
        RefreshKind::nothing().with_memory(MemoryRefreshKind::nothing().with_ram()),
    );
    let total_bytes = sys.total_memory();
    if total_bytes == 0 {
        return 3;
    }
    slots_for_ram_bytes(total_bytes)
}

/// Pure function mapping physical RAM bytes to recommended slot count.
pub fn slots_for_ram_bytes(total_bytes: u64) -> usize {
    let total_gb = total_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
    if total_gb < 1.2 {
        3
    } else if total_gb < 2.5 {
        5
    } else {
        8
    }
}

/// Generate a unique default node name: `edge-<hostname>-<6hex>`.
pub fn default_node_name() -> String {
    let host = System::host_name()
        .filter(|h| !h.trim().is_empty())
        .unwrap_or_else(|| "node".to_owned());
    let short_hex = Uuid::new_v4().simple().to_string();
    let suffix = short_hex.get(..6).unwrap_or("000000");
    format!("edge-{host}-{suffix}")
}

/// Platform-appropriate default scratch directory (`/tmp/streamkeeper-edge` on Unix).
pub fn default_scratch_dir() -> PathBuf {
    #[cfg(unix)]
    {
        PathBuf::from("/tmp/streamkeeper-edge")
    }
    #[cfg(not(unix))]
    {
        env::temp_dir().join("streamkeeper-edge")
    }
}

/// Validate that a `session_id` or `job_id` matches `^[A-Za-z0-9_-]{1,64}$`.
///
/// Prevents path traversal (`..`, `/`, `\`, NUL) before joining onto `scratch_dir`.
#[inline]
pub fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn safe_id_validation_rejects_traversal_and_empty() {
        assert!(is_safe_id("550e8400-e29b-41d4-a716-446655440000"));
        assert!(is_safe_id("job_123-ABC"));
        assert!(!is_safe_id(""));
        assert!(!is_safe_id("../etc/passwd"));
        assert!(!is_safe_id("abc/def"));
        assert!(!is_safe_id("abc\\def"));
        assert!(!is_safe_id("id\0null"));
        assert!(!is_safe_id(&"a".repeat(65)));
    }

    #[test]
    fn slots_for_ram_tiers_match_python_parity() {
        let gib = 1024_u64 * 1024 * 1024;
        assert_eq!(slots_for_ram_bytes(gib), 3);
        assert_eq!(slots_for_ram_bytes(2 * gib), 5);
        assert_eq!(slots_for_ram_bytes(4 * gib), 8);
    }

    #[test]
    fn config_parsing_and_clamping() {
        let mut map = HashMap::new();
        map.insert("MASTER_API_URL", "https://api.example.com///".to_owned());
        map.insert("WORKER_AUTH_TOKEN", "  tok_123  ".to_owned());
        map.insert("NODE_NAME", "edge-sg-01".to_owned());
        map.insert("NODE_REGION", "sg".to_owned());
        map.insert("MAX_CONCURRENT_SLOTS", "6".to_owned());
        map.insert("HEARTBEAT_INTERVAL", "15".to_owned());
        map.insert("CLAIM_POLL_INTERVAL", "2.5".to_owned());
        map.insert("HLS_SEGMENT_SECONDS", "99".to_owned());
        map.insert(
            "TIKTOK_WORKER_RESOLVER_URL",
            "https://resolver.streamkeeper.dpdns.org".to_owned(),
        );
        map.insert("TIKTOK_WORKER_RESOLVER_KEY", "secret-key".to_owned());
        map.insert("ENABLE_DISTRIBUTED_EXPORT", "true".to_owned());

        let cfg = EdgeConfig::from_lookup(|k| map.get(k).cloned());
        assert_eq!(cfg.master_api_url, "https://api.example.com");
        assert_eq!(cfg.worker_auth_token, "tok_123");
        assert_eq!(cfg.node_name, "edge-sg-01");
        assert_eq!(cfg.node_region, "sg");
        assert_eq!(cfg.max_concurrent_slots, 6);
        assert_eq!(cfg.heartbeat_interval, Duration::from_secs(15));
        assert_eq!(cfg.claim_poll_interval, Duration::from_secs_f64(2.5));
        assert_eq!(cfg.hls_segment_seconds, 30);
        assert!(cfg.has_local_resolver_url);
        assert!(cfg.enable_distributed_export);
    }

    #[test]
    fn config_clamps_hls_segment_low_and_handles_invalid_numbers() {
        let mut map = HashMap::new();
        map.insert("HLS_SEGMENT_SECONDS", "1".to_owned());
        map.insert("HEARTBEAT_INTERVAL", "not-a-number".to_owned());
        map.insert("CLAIM_POLL_INTERVAL", "nan".to_owned());
        map.insert("ENABLE_DISTRIBUTED_EXPORT", "no".to_owned());

        let cfg = EdgeConfig::from_lookup(|k| map.get(k).cloned());
        assert_eq!(cfg.hls_segment_seconds, 2);
        assert_eq!(cfg.heartbeat_interval, Duration::from_secs(10));
        assert_eq!(cfg.claim_poll_interval, Duration::from_secs_f64(1.5));
        assert!(!cfg.enable_distributed_export);
        assert!(!cfg.has_local_resolver_url);
    }
}
