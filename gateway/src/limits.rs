use pingora_limits::inflight::{Guard, Inflight};
use pingora_limits::rate::Rate;
use sha2::{Digest, Sha256};
use std::time::Duration;

const MB: u64 = 1024 * 1024;

pub struct EdgeLimiter {
    api_rate: Rate,
    seek_hint_rate: Rate,
    sse_inflight: Inflight,
    rate_limit_per_min: isize,
    sse_max_inflight_per_ip: isize,
}

pub fn has_unsafe_api_path(raw_path: &str) -> bool {
    if raw_path.contains('\\') || raw_path.contains('\0') {
        return true;
    }
    let lower = raw_path.to_ascii_lowercase();
    if lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%00")
    {
        return true;
    }
    raw_path.split('/').any(|seg| seg == "." || seg == "..")
}

pub fn normalize_collapsed_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut prev_slash = false;
    for ch in path.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
                prev_slash = true;
            }
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    out
}

pub fn is_node_dataplane_path(norm: &str) -> bool {
    matches!(
        norm,
        "/api/v1/nodes/register"
            | "/api/v1/nodes/heartbeat"
            | "/api/v1/nodes/claim-job"
            | "/api/v1/nodes/claim-export-job"
            | "/api/v1/nodes/report-progress"
            | "/api/v1/nodes/report-export-progress"
            | "/api/v1/nodes/finish-job"
            | "/api/v1/nodes/fail-export-job"
            | "/api/v1/nodes/upload-segment"
            | "/api/v1/nodes/upload-manifest"
            | "/api/v1/nodes/upload-export-file"
    )
}

pub fn is_seek_hint_path(norm: &str) -> bool {
    let Some(rest) = norm.strip_prefix("/api/v1/recordings/") else {
        return false;
    };
    let Some(rec_id) = rest.strip_suffix("/seek-hint") else {
        return false;
    };
    !rec_id.is_empty() && !rec_id.contains('/')
}

impl EdgeLimiter {
    pub fn new(rate_limit_per_min: isize, sse_max_inflight_per_ip: isize) -> Self {
        Self {
            api_rate: Rate::new(Duration::from_secs(60)),
            seek_hint_rate: Rate::new(Duration::from_secs(60)),
            sse_inflight: Inflight::new(),
            rate_limit_per_min,
            sse_max_inflight_per_ip,
        }
    }

    fn check_and_observe(
        rate: &Rate,
        token_key: Option<&[u8; 33]>,
        token_limit: isize,
        ip_key: &(&str, &str),
        ip_limit: isize,
    ) -> Result<(), isize> {
        // Peek with delta=0 before incrementing so rejected 429 requests do not
        // inflate the estimator and extend lockout windows.
        if let Some(tk) = token_key {
            let cur = rate.observe(tk, 0);
            if cur < 0 || cur >= token_limit {
                return Err(token_limit);
            }
        }
        let cur_ip = rate.observe(ip_key, 0);
        if cur_ip < 0 || cur_ip >= ip_limit {
            return Err(ip_limit);
        }
        if let Some(tk) = token_key {
            let count = rate.observe(tk, 1);
            if count < 0 || count > token_limit {
                return Err(token_limit);
            }
        }
        let ip_count = rate.observe(ip_key, 1);
        if ip_count < 0 || ip_count > ip_limit {
            return Err(ip_limit);
        }
        Ok(())
    }

    pub fn should_rate_limit(path: &str) -> bool {
        let norm = normalize_collapsed_path(path);
        if !norm.starts_with("/api/") {
            return false;
        }
        if norm.starts_with("/api/v1/events/stream")
            || norm.starts_with("/api/v1/system/logs/stream")
            || is_node_dataplane_path(&norm)
            || norm.starts_with("/api/media/")
            || norm.starts_with("/api/v1/media/")
            || norm == "/api/healthz"
        {
            return false;
        }
        true
    }

    /// Returns Ok(()) or Err(limit_hit) when rate limit is exceeded.
    pub fn check_api_rate(
        &self,
        path: &str,
        auth_header: Option<&str>,
        node_auth_header: Option<&str>,
        client_ip: &str,
    ) -> Result<(), isize> {
        if self.rate_limit_per_min <= 0 {
            return Ok(());
        }

        let norm = normalize_collapsed_path(path);
        // Protect unauthenticated /api/v1/nodes/<dataplane> requests (e.g. /register or
        // missing x-node-auth) with standard IP rate limiting, while allowing authenticated
        // edge node uploads under a high protective per-IP ceiling (never unlimited bypass).
        // Admin /api/v1/nodes management routes always fall through to normal API rate limits.
        if is_node_dataplane_path(&norm) {
            let has_node_token = node_auth_header.map(str::trim).is_some_and(|s| s.len() >= 16);
            if has_node_token {
                let dp_ceiling = self.rate_limit_per_min.saturating_mul(20).max(2000);
                let dp_count = self.api_rate.observe(&("nodes_dp_ip", client_ip), 1);
                if dp_count < 0 || dp_count > dp_ceiling {
                    return Err(dp_ceiling);
                }
                return Ok(());
            }
            let ip_count = self.api_rate.observe(&("nodes_ip", client_ip), 1);
            if ip_count < 0 || ip_count > self.rate_limit_per_min {
                return Err(self.rate_limit_per_min);
            }
            return Ok(());
        }

        if !Self::should_rate_limit(&norm) {
            return Ok(());
        }

        // Only Bearer credentials participate in general API token bucketing; never let
        // arbitrary X-Node-Auth headers amplify per-IP limits on regular API endpoints.
        let token_key = client_token_key(auth_header);
        if is_seek_hint_path(&norm) {
            // Isolate best-effort HLS cache-warming hints from general API traffic so
            // heavy scrubbing on multi-hour recordings can never starve /playback or SSE tickets.
            let seek_limit = self
                .rate_limit_per_min
                .saturating_mul(2)
                .min(360)
                .max(self.rate_limit_per_min);
            let ip_limit = if token_key.is_some() {
                seek_limit.max(seek_limit.saturating_mul(5).min(1200))
            } else {
                seek_limit
            };
            return Self::check_and_observe(
                &self.seek_hint_rate,
                token_key.as_ref(),
                seek_limit,
                &("seek_ip", client_ip),
                ip_limit,
            );
        }

        let ip_limit = if token_key.is_some() {
            self.rate_limit_per_min
                .max(self.rate_limit_per_min.saturating_mul(5).min(900))
        } else {
            self.rate_limit_per_min
        };
        Self::check_and_observe(
            &self.api_rate,
            token_key.as_ref(),
            self.rate_limit_per_min,
            &("ip", client_ip),
            ip_limit,
        )
    }

    pub fn acquire_sse_guard(&self, path: &str, client_ip: &str) -> Result<Option<Guard>, isize> {
        if self.sse_max_inflight_per_ip <= 0 {
            return Ok(None);
        }
        let norm = normalize_collapsed_path(path);
        if !norm.starts_with("/api/v1/events/stream")
            && !norm.starts_with("/api/v1/system/logs/stream")
        {
            return Ok(None);
        }
        let (guard, current) = self.sse_inflight.incr(("sse", client_ip), 1);
        if current < 0 || current > self.sse_max_inflight_per_ip {
            drop(guard);
            return Err(self.sse_max_inflight_per_ip);
        }
        Ok(Some(guard))
    }
}

pub fn max_upload_bytes(path: &str) -> Option<u64> {
    let norm = normalize_collapsed_path(path);
    match norm.as_str() {
        "/api/v1/nodes/upload-segment" => Some(65 * MB),
        "/api/v1/nodes/upload-export-file" => Some(1025 * MB),
        "/api/v1/nodes/upload-manifest" => Some(3 * MB),
        p if p.starts_with("/api/") => Some(16 * MB),
        _ => None,
    }
}

pub fn check_node_upload_limit(path: &str, content_length: Option<&str>) -> bool {
    let Some(max_bytes) = max_upload_bytes(path) else {
        return true;
    };
    let Some(raw) = content_length else {
        return true;
    };
    match raw.trim().parse::<u64>() {
        Ok(val) => val <= max_bytes,
        Err(_) => false,
    }
}

fn is_base64url_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'=')
}

fn is_plausible_bearer_token(token: &str) -> bool {
    // StreamKeeper API key format (`sk_...`)
    if token.starts_with("sk_") && token.len() >= 10 && is_base64url_segment(token) {
        return true;
    }
    // Compact JWS/JWT format (`header.payload.signature`, e.g. Google OIDC)
    if token.len() >= 40 {
        let mut parts = token.split('.');
        if let (Some(a), Some(b), Some(c), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        {
            return a.len() >= 8
                && b.len() >= 8
                && c.len() >= 16
                && is_base64url_segment(a)
                && is_base64url_segment(b)
                && is_base64url_segment(c);
        }
    }
    false
}

fn client_token_key(auth_header: Option<&str>) -> Option<[u8; 33]> {
    if let Some(auth) = auth_header {
        let bytes = auth.as_bytes();
        if bytes.len() >= 7 && bytes[..7].eq_ignore_ascii_case(b"bearer ") {
            let token = auth[7..].trim();
            if !token.is_empty() && is_plausible_bearer_token(token) {
                return Some(tagged_sha256(b't', token));
            }
        }
    }
    None
}

fn tagged_sha256(tag: u8, input: &str) -> [u8; 33] {
    let mut out = [0u8; 33];
    out[0] = tag;
    let digest = Sha256::digest(input.as_bytes());
    out[1..].copy_from_slice(&digest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_unsafe_api_path_detection_and_normalization() {
        assert!(has_unsafe_api_path("/api/v1/nodes/../targets"));
        assert!(has_unsafe_api_path("/api/v1/nodes/%2e%2e/targets"));
        assert!(has_unsafe_api_path("/api/v1/nodes/%2E%2E/targets"));
        assert!(has_unsafe_api_path("/api/v1/nodes\\targets"));
        assert!(has_unsafe_api_path("/api/v1/nodes/%2f/targets"));
        assert!(!has_unsafe_api_path("/api/v1/targets"));
        assert!(!has_unsafe_api_path("/media/sess1/seg_00001.ts"));

        assert_eq!(
            normalize_collapsed_path("/api/v1/nodes//upload-segment"),
            "/api/v1/nodes/upload-segment"
        );
        assert!(!check_node_upload_limit(
            "/api/v1/nodes//upload-manifest",
            Some("10485760")
        ));
        assert!(EdgeLimiter::should_rate_limit("/api//v1/targets"));
    }

    #[test]
    fn test_fake_bearer_cannot_amplify_ip_limit_and_unauthed_nodes_throttled() {
        let limiter = EdgeLimiter::new(2, 4);
        // Arbitrary random 20+ char Bearer strings must not be treated as valid tokens
        // (prevents 5x per-IP rate-limit amplification on public endpoints).
        assert!(!is_plausible_bearer_token("random_junk_string_over_20_chars"));
        assert!(is_plausible_bearer_token("sk_test_token_123"));
        assert!(is_plausible_bearer_token(
            "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_segment_abcdef"
        ));

        for _ in 0..2 {
            assert!(limiter
                .check_api_rate(
                    "/api/v1/billing/plans",
                    Some("Bearer random_junk_string_over_20_chars"),
                    None,
                    "198.51.100.10"
                )
                .is_ok());
        }
        assert!(limiter
            .check_api_rate(
                "/api/v1/billing/plans",
                Some("Bearer different_random_junk_over_20_chars"),
                None,
                "198.51.100.10"
            )
            .is_err());

        // Unauthenticated /api/v1/nodes/* is rate-limited; authenticated x-node-auth is exempt.
        for _ in 0..2 {
            assert!(limiter
                .check_api_rate("/api/v1/nodes/register", None, None, "198.51.100.20")
                .is_ok());
        }
        assert!(limiter
            .check_api_rate("/api/v1/nodes/register", None, None, "198.51.100.20")
            .is_err());
        assert!(limiter
            .check_api_rate(
                "/api/v1/nodes/upload-segment",
                None,
                Some("valid-edge-node-token-123456"),
                "198.51.100.20"
            )
            .is_ok());
    }

    #[test]
    fn test_seek_hint_uses_isolated_bucket_and_rejected_429_does_not_inflate_general() {
        assert!(is_seek_hint_path(
            "/api/v1/recordings/01a26800-4d0c-7f23-82d1-8f2d34eac7f8/seek-hint"
        ));
        assert!(!is_seek_hint_path("/api/v1/recordings/seek-hint"));
        assert!(!is_seek_hint_path("/api/v1/recordings/a/b/seek-hint"));

        let limiter = EdgeLimiter::new(2, 4);
        let auth = Some("Bearer sk_test_seek_token_123");
        let ip = "198.51.100.55";
        let hint_path = "/api/v1/recordings/01a26800-4d0c-7f23-82d1-8f2d34eac7f8/seek-hint";

        // seek-hint gets 2x general limit (4) in its own bucket
        for _ in 0..4 {
            assert!(limiter.check_api_rate(hint_path, auth, None, ip).is_ok());
        }
        assert!(limiter.check_api_rate(hint_path, auth, None, ip).is_err());

        // Exhausting seek-hint must never consume the general API bucket
        assert!(limiter
            .check_api_rate("/api/v1/events/ticket", auth, None, ip)
            .is_ok());
        assert!(limiter
            .check_api_rate("/api/v1/users/me", auth, None, ip)
            .is_ok());
        assert!(limiter
            .check_api_rate("/api/v1/users/me", auth, None, ip)
            .is_err());
    }
}
