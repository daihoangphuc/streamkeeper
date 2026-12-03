use pingora_limits::inflight::{Guard, Inflight};
use pingora_limits::rate::Rate;
use sha2::{Digest, Sha256};
use std::time::Duration;

const MB: u64 = 1024 * 1024;

pub struct EdgeLimiter {
    api_rate: Rate,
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

impl EdgeLimiter {
    pub fn new(rate_limit_per_min: isize, sse_max_inflight_per_ip: isize) -> Self {
        Self {
            api_rate: Rate::new(Duration::from_secs(60)),
            sse_inflight: Inflight::new(),
            rate_limit_per_min,
            sse_max_inflight_per_ip,
        }
    }

    pub fn should_rate_limit(path: &str) -> bool {
        let norm = normalize_collapsed_path(path);
        if !norm.starts_with("/api/") {
            return false;
        }
        if norm.starts_with("/api/v1/events/stream")
            || norm.starts_with("/api/v1/system/logs/stream")
            || norm.starts_with("/api/v1/nodes")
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
        if self.rate_limit_per_min <= 0 || !Self::should_rate_limit(path) {
            return Ok(());
        }

        let token_key = client_token_key(auth_header, node_auth_header);
        if let Some(ref tk) = token_key {
            let count = self.api_rate.observe(tk, 1);
            if count > self.rate_limit_per_min {
                return Err(self.rate_limit_per_min);
            }
        }

        let ip_limit = if token_key.is_some() {
            self.rate_limit_per_min
                .max((self.rate_limit_per_min * 5).min(900))
        } else {
            self.rate_limit_per_min
        };
        let ip_count = self.api_rate.observe(&("ip", client_ip), 1);
        if ip_count > ip_limit {
            return Err(ip_limit);
        }
        Ok(())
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
        let key = format!("sse:{client_ip}");
        let (guard, current) = self.sse_inflight.incr(key, 1);
        if current > self.sse_max_inflight_per_ip {
            drop(guard);
            return Err(self.sse_max_inflight_per_ip);
        }
        Ok(Some(guard))
    }
}

pub fn check_node_upload_limit(path: &str, content_length: Option<&str>) -> bool {
    let norm = normalize_collapsed_path(path);
    let max_bytes = match norm.as_str() {
        "/api/v1/nodes/upload-segment" => 65 * MB,
        "/api/v1/nodes/upload-export-file" => 1025 * MB,
        "/api/v1/nodes/upload-manifest" => 3 * MB,
        _ => return true,
    };
    let Some(raw) = content_length else {
        return true;
    };
    match raw.trim().parse::<u64>() {
        Ok(val) => val <= max_bytes,
        Err(_) => false,
    }
}

fn is_plausible_bearer_token(token: &str) -> bool {
    if token.starts_with("sk_") && token.len() >= 10 {
        return true;
    }
    if token.len() >= 20 {
        return true;
    }
    let mut parts = token.split('.');
    matches!(
        (parts.next(), parts.next(), parts.next(), parts.next()),
        (Some(a), Some(b), Some(c), None) if !a.is_empty() && !b.is_empty() && !c.is_empty()
    )
}

fn client_token_key(auth_header: Option<&str>, node_auth_header: Option<&str>) -> Option<[u8; 33]> {
    if let Some(auth) = auth_header {
        if auth.len() >= 7 && auth[..7].eq_ignore_ascii_case("bearer ") {
            let token = auth[7..].trim();
            if !token.is_empty() && is_plausible_bearer_token(token) {
                return Some(tagged_sha256(b't', token));
            }
        }
    }
    if let Some(node) = node_auth_header.map(str::trim).filter(|s| s.len() >= 16) {
        return Some(tagged_sha256(b'n', node));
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
}
