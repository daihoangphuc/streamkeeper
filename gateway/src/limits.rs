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
        if !path.starts_with("/api/") {
            return false;
        }
        if path.starts_with("/api/v1/events/stream")
            || path.starts_with("/api/v1/system/logs/stream")
            || path.starts_with("/api/v1/nodes")
            || path.starts_with("/api/media/")
            || path.starts_with("/api/v1/media/")
            || path == "/api/healthz"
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
        if !path.starts_with("/api/v1/events/stream")
            && !path.starts_with("/api/v1/system/logs/stream")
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
    let max_bytes = match path {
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

fn client_token_key(auth_header: Option<&str>, node_auth_header: Option<&str>) -> Option<[u8; 33]> {
    if let Some(auth) = auth_header {
        if auth.len() >= 7 && auth[..7].eq_ignore_ascii_case("bearer ") {
            let token = auth[7..].trim();
            if !token.is_empty() {
                return Some(tagged_sha256(b't', token));
            }
        }
    }
    if let Some(node) = node_auth_header.map(str::trim).filter(|s| !s.is_empty()) {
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
