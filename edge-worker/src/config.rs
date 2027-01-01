//! Environment configuration, hardware-aware slot detection, and shared constants.
//!
//! Designed to run completely standalone with only `MASTER_API_URL` and
//! `WORKER_AUTH_TOKEN` — zero dependency on backend DB or `SECRET_KEY`.

use std::env;
use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;
use std::time::Duration;

use sysinfo::{MemoryRefreshKind, RefreshKind, System};
use tracing::info;
use url::{Host, Url};
use uuid::Uuid;

/// Retired legacy hostnames automatically rewritten at startup so PaaS edge nodes
/// whose container environment still holds the old domain seamlessly connect to
/// the active control plane after the old domain is retired.
const RETIRED_ENDPOINT_HOST_MAP: &[(&str, &str)] = &[
    (
        "origin.streamkeeper.dpdns.org",
        "origin.streamkeeper.loc.cc",
    ),
    ("streamkeeper.dpdns.org", "origin.streamkeeper.loc.cc"),
    (
        "resolver.streamkeeper.dpdns.org",
        "resolver.streamkeeper.loc.cc",
    ),
];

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
#[derive(Clone)]
pub struct EdgeConfig {
    pub master_api_url: String,
    pub worker_auth_token: String,
    pub node_name: String,
    pub node_region: String,
    pub max_concurrent_slots: usize,
    pub scratch_dir: PathBuf,
    pub heartbeat_interval: Duration,
    pub claim_poll_interval: Duration,
    pub has_local_claim_poll_interval: bool,
    pub hls_segment_seconds: u32,
    pub hls_container: String,
    pub has_local_hls_container: bool,
    pub recorder_engine: String,
    pub resolver_url: String,
    pub resolver_key: String,
    pub has_local_resolver_url: bool,
    pub enable_distributed_export: bool,
    pub sweeper_interval: Duration,
}

impl fmt::Debug for EdgeConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EdgeConfig")
            .field("master_api_url", &self.master_api_url)
            .field(
                "worker_auth_token",
                &if self.worker_auth_token.is_empty() {
                    "<empty>"
                } else {
                    "[REDACTED]"
                },
            )
            .field("node_name", &self.node_name)
            .field("node_region", &self.node_region)
            .field("max_concurrent_slots", &self.max_concurrent_slots)
            .field("scratch_dir", &self.scratch_dir)
            .field("heartbeat_interval", &self.heartbeat_interval)
            .field("claim_poll_interval", &self.claim_poll_interval)
            .field(
                "has_local_claim_poll_interval",
                &self.has_local_claim_poll_interval,
            )
            .field("hls_segment_seconds", &self.hls_segment_seconds)
            .field("hls_container", &self.hls_container)
            .field("has_local_hls_container", &self.has_local_hls_container)
            .field("recorder_engine", &self.recorder_engine)
            .field("resolver_url", &self.resolver_url)
            .field(
                "resolver_key",
                &if self.resolver_key.is_empty() {
                    "<empty>"
                } else {
                    "[REDACTED]"
                },
            )
            .field("has_local_resolver_url", &self.has_local_resolver_url)
            .field("enable_distributed_export", &self.enable_distributed_export)
            .field("sweeper_interval", &self.sweeper_interval)
            .finish()
    }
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
            .map(|v| migrate_retired_endpoint_url(&v))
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

        let raw_claim_poll = lookup("CLAIM_POLL_INTERVAL")
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty() && !v.eq_ignore_ascii_case("auto"));
        let parsed_claim_poll = raw_claim_poll
            .as_deref()
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| v.clamp(0.1, 60.0));
        let has_local_claim_poll_interval = parsed_claim_poll.is_some();
        // Default 3s (was 1.5s): the master poller only discovers a live
        // target every ~60s, so claim-polling faster than 3s buys almost no
        // start latency while each poll is a gateway->API request + auth +
        // DB query on the 2 vCPU / 1 GiB origin (10 nodes: ~6.7 -> ~3.3
        // req/s). CLAIM_POLL_INTERVAL still overrides locally; without it
        // the master may sync a tiered interval after registration.
        let claim_poll_secs = parsed_claim_poll.unwrap_or(3.0);

        let hls_segment_seconds = lookup("HLS_SEGMENT_SECONDS")
            .and_then(|v| v.trim().parse::<i64>().ok())
            .map(|v| v.clamp(2, 30) as u32)
            .unwrap_or(8);

        let raw_hls_container = lookup("HLS_CONTAINER")
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        let has_local_hls_container = raw_hls_container.is_some();
        let hls_container = raw_hls_container
            .as_deref()
            .map(normalize_hls_container)
            .unwrap_or_else(|| "ts".to_owned());

        let recorder_engine = lookup("RECORDER_ENGINE")
            .map(|v| v.trim().to_ascii_lowercase())
            .filter(|v| matches!(v.as_str(), "auto" | "rust" | "ffmpeg"))
            .unwrap_or_else(|| "auto".to_owned());

        let resolver_url = lookup("TIKTOK_WORKER_RESOLVER_URL")
            .map(|v| v.trim().to_owned())
            .map(|v| {
                if v.is_empty() {
                    v
                } else {
                    migrate_retired_endpoint_url(&v)
                }
            })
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
            has_local_claim_poll_interval,
            hls_segment_seconds,
            hls_container,
            has_local_hls_container,
            recorder_engine,
            resolver_url,
            resolver_key,
            has_local_resolver_url,
            enable_distributed_export,
            sweeper_interval: Duration::from_secs(RETAINED_SWEEPER_INTERVAL_SECS),
        }
    }
}

/// Rewrite an exact retired legacy hostname to its active replacement while
/// preserving scheme, port, and path. Any other URL is returned unchanged.
pub fn migrate_retired_endpoint_url(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    let Ok(mut parsed) = Url::parse(trimmed) else {
        return trimmed.to_owned();
    };
    let Some(host) = parsed.host_str().map(str::to_owned) else {
        return trimmed.to_owned();
    };
    for &(retired, active) in RETIRED_ENDPOINT_HOST_MAP {
        if host.eq_ignore_ascii_case(retired) && parsed.set_host(Some(active)).is_ok() {
            info!(
                from_host = retired,
                to_host = active,
                "migrated_retired_endpoint_host"
            );
            return parsed.as_str().trim_end_matches('/').to_owned();
        }
    }
    trimmed.to_owned()
}

/// Normalize a container format string (`"fmp4"` | `"cmaf"` | `"m4s"` -> `"fmp4"`, else `"ts"`).
pub fn normalize_hls_container(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "fmp4" | "cmaf" | "m4s" => "fmp4".to_owned(),
        _ => "ts".to_owned(),
    }
}

/// Apply bounded ±15% jitter to a claim-poll interval using a `[0.0, 1.0]` sample.
///
/// Prevents synchronized herd polling when multiple PaaS containers restart together.
pub fn jittered_poll_duration(base: Duration, unit_sample: f64) -> Duration {
    let sample = if unit_sample.is_finite() {
        unit_sample.clamp(0.0, 1.0)
    } else {
        0.5
    };
    let factor = 0.85 + 0.30 * sample;
    let secs = (base.as_secs_f64() * factor).clamp(0.1, 60.0);
    Duration::from_secs_f64(secs)
}

/// Calculate safe concurrent recording slots based on effective RAM (cgroup v2 or host) to avoid OOM.
pub fn detect_safe_default_slots() -> usize {
    let sys = System::new_with_specifics(
        RefreshKind::nothing().with_memory(MemoryRefreshKind::nothing().with_ram()),
    );
    let total_bytes = crate::telemetry::effective_total_memory_bytes(sys.total_memory());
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

fn is_disallowed_ipv4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    v4.is_private()
        || v4.is_loopback()
        || v4.is_link_local()
        || v4.is_broadcast()
        || v4.is_documentation()
        || v4.is_unspecified()
        || v4.is_multicast()
        || o[0] == 0
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 64) // 100.64.0.0/10 CGNAT
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19)) // 198.18.0.0/15 benchmark
        || o[0] >= 240 // 240.0.0.0/4 reserved
}

fn is_disallowed_ipv6(v6: Ipv6Addr) -> bool {
    if let Some(v4) = v6.to_ipv4_mapped().or_else(|| v6.to_ipv4()) {
        return is_disallowed_ipv4(v4);
    }
    let segs = v6.segments();
    v6.is_loopback()
        || v6.is_unspecified()
        || v6.is_multicast()
        || (segs[0] & 0xfe00) == 0xfc00 // fc00::/7 unique local
        || (segs[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
        || (segs[0] == 0x2001 && segs[1] == 0x0db8) // documentation
}

/// Validate that a URL is safe for external media/resolver access (anti-SSRF & option-injection).
pub fn is_safe_public_url(raw: &str, require_https: bool) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed
            .bytes()
            .any(|b| b == b'\r' || b == b'\n' || b == b'\0')
    {
        return false;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };
    let scheme_ok = if require_https {
        parsed.scheme() == "https"
    } else {
        matches!(parsed.scheme(), "http" | "https")
    };
    if !scheme_ok {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    match parsed.host() {
        Some(Host::Ipv4(v4)) => !is_disallowed_ipv4(v4),
        Some(Host::Ipv6(v6)) => !is_disallowed_ipv6(v6),
        Some(Host::Domain(domain)) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if lower.is_empty()
                || lower == "localhost"
                || lower == "metadata"
                || lower.ends_with(".localhost")
                || lower.ends_with(".local")
                || lower.ends_with(".internal")
                || lower.ends_with(".home.arpa")
            {
                return false;
            }
            if let Ok(ip) = lower.parse::<IpAddr>() {
                return match ip {
                    IpAddr::V4(v4) => !is_disallowed_ipv4(v4),
                    IpAddr::V6(v6) => !is_disallowed_ipv6(v6),
                };
            }
            true
        }
        None => false,
    }
}

/// Validate a comma-separated list of Master-pushed resolver URLs (all must be HTTPS public URLs).
pub fn is_safe_master_resolver_list(raw: &str) -> bool {
    let mut count = 0usize;
    for part in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if !is_safe_public_url(part, true) {
            return false;
        }
        count += 1;
    }
    count > 0
}

/// Return true if a URL points to a loopback address (`localhost`, `127.0.0.1`, `::1`).
pub fn is_loopback_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return false;
    };
    match parsed.host() {
        Some(Host::Ipv4(v4)) => v4.is_loopback(),
        Some(Host::Ipv6(v6)) => v6.is_loopback(),
        Some(Host::Domain(d)) => {
            let l = d.trim_end_matches('.').to_ascii_lowercase();
            l == "localhost" || l.ends_with(".localhost")
        }
        None => false,
    }
}

/// Redact query parameters, fragments, and credentials from a URL before structured logging.
pub fn redact_url_for_log(raw: &str) -> String {
    match Url::parse(raw.trim()) {
        Ok(mut parsed) => {
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            parsed.set_query(None);
            parsed.set_fragment(None);
            parsed.to_string()
        }
        Err(_) => "<redacted-url>".to_owned(),
    }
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
            "https://resolver.streamkeeper.loc.cc".to_owned(),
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
        assert!(cfg.has_local_claim_poll_interval);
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
        assert_eq!(cfg.claim_poll_interval, Duration::from_secs_f64(3.0));
        assert!(!cfg.has_local_claim_poll_interval);
        assert!(!cfg.enable_distributed_export);
        assert!(!cfg.has_local_resolver_url);
    }

    #[test]
    fn config_hls_segment_defaults_to_8() {
        let map: HashMap<&str, String> = HashMap::new();
        let cfg = EdgeConfig::from_lookup(|k| map.get(k).cloned());
        assert_eq!(cfg.hls_segment_seconds, 8);
    }

    #[test]
    fn config_auto_claim_poll_allows_master_sync_and_jitter_bounds() {
        let mut map = HashMap::new();
        map.insert("CLAIM_POLL_INTERVAL", "auto".to_owned());
        let cfg = EdgeConfig::from_lookup(|k| map.get(k).cloned());
        assert!(!cfg.has_local_claim_poll_interval);
        assert_eq!(cfg.claim_poll_interval, Duration::from_secs_f64(3.0));

        let base = Duration::from_secs(12);
        let low = jittered_poll_duration(base, 0.0).as_secs_f64();
        let mid = jittered_poll_duration(base, 0.5).as_secs_f64();
        let high = jittered_poll_duration(base, 1.0).as_secs_f64();
        let nan_fallback = jittered_poll_duration(base, f64::NAN).as_secs_f64();
        assert!((low - 10.2).abs() < 1e-6);
        assert!((mid - 12.0).abs() < 1e-6);
        assert!((high - 13.8).abs() < 1e-6);
        assert!((nan_fallback - 12.0).abs() < 1e-6);
        assert!(jittered_poll_duration(Duration::from_secs(60), 1.0) <= Duration::from_secs(60));
    }

    #[test]
    fn retired_legacy_hosts_are_automatically_migrated_at_startup() {
        let mut map = HashMap::new();
        map.insert(
            "MASTER_API_URL",
            "https://origin.streamkeeper.dpdns.org///".to_owned(),
        );
        map.insert(
            "TIKTOK_WORKER_RESOLVER_URL",
            "https://resolver.streamkeeper.dpdns.org/tiktok/live".to_owned(),
        );

        let cfg = EdgeConfig::from_lookup(|k| map.get(k).cloned());
        assert_eq!(cfg.master_api_url, "https://origin.streamkeeper.loc.cc");
        assert_eq!(
            cfg.resolver_url,
            "https://resolver.streamkeeper.loc.cc/tiktok/live"
        );
        assert!(cfg.has_local_resolver_url);

        // Apex legacy host also maps to the active origin host (case-insensitive)
        assert_eq!(
            migrate_retired_endpoint_url("https://STREAMKEEPER.DPDNS.ORG/"),
            "https://origin.streamkeeper.loc.cc"
        );
        // Active hosts and unrelated lookalike subdomains stay completely untouched
        assert_eq!(
            migrate_retired_endpoint_url("https://origin.streamkeeper.loc.cc"),
            "https://origin.streamkeeper.loc.cc"
        );
        assert_eq!(
            migrate_retired_endpoint_url("https://evil-origin.streamkeeper.dpdns.org"),
            "https://evil-origin.streamkeeper.dpdns.org"
        );
    }
}
