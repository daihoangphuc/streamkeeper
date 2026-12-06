use std::env;
use std::fmt;
use std::path::PathBuf;

#[derive(Clone)]
pub struct GatewayConfig {
    pub env: String,
    pub listen_addr: String,
    pub api_upstream: String,
    pub static_root: PathBuf,
    pub media_cache_root: PathBuf,
    pub secret_key: String,
    pub edge_node_auth_secret: String,
    pub trusted_hosts: Vec<String>,
    pub trust_proxy_headers: bool,
    pub rate_limit_per_min: isize,
    pub sse_max_inflight_per_ip: isize,
    pub threads: usize,
}

impl fmt::Debug for GatewayConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GatewayConfig")
            .field("env", &self.env)
            .field("listen_addr", &self.listen_addr)
            .field("api_upstream", &self.api_upstream)
            .field("static_root", &self.static_root)
            .field("media_cache_root", &self.media_cache_root)
            .field("secret_key", &"[REDACTED]")
            .field("edge_node_auth_secret", &"[REDACTED]")
            .field("trusted_hosts", &self.trusted_hosts)
            .field("trust_proxy_headers", &self.trust_proxy_headers)
            .field("rate_limit_per_min", &self.rate_limit_per_min)
            .field("sse_max_inflight_per_ip", &self.sse_max_inflight_per_ip)
            .field("threads", &self.threads)
            .finish()
    }
}

impl GatewayConfig {
    pub fn from_env() -> Self {
        let env_mode = env_non_empty("ENV", "production");
        let listen_addr = env_non_empty("GATEWAY_LISTEN", "0.0.0.0:80");
        let api_upstream = env_non_empty("API_UPSTREAM", "api:8000");
        let static_root = PathBuf::from(env_non_empty("STATIC_ROOT", "/srv"));
        let media_cache_root = PathBuf::from(env_non_empty("MEDIA_CACHE_ROOT", "/srv/media"));

        let secret_key = env::var("SECRET_KEY")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "change-me".to_string());
        let edge_node_auth_secret = env::var("EDGE_NODE_AUTH_SECRET")
            .unwrap_or_default()
            .trim()
            .to_string();

        let trusted_raw = env::var("TRUSTED_HOSTS").unwrap_or_default();
        let trusted_hosts = parse_trusted_hosts(&trusted_raw);
        let trust_proxy_headers = env::var("TRUST_PROXY_HEADERS")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);

        let rate_limit_per_min = env::var("RATE_LIMIT_API_REQUESTS_PER_MINUTE")
            .ok()
            .and_then(|v| v.trim().parse::<isize>().ok())
            .unwrap_or(180);

        let sse_max_inflight_per_ip = env::var("GATEWAY_SSE_MAX_INFLIGHT_PER_IP")
            .ok()
            .and_then(|v| v.trim().parse::<isize>().ok())
            .unwrap_or(24);

        let threads = env::var("GATEWAY_THREADS")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&n| n >= 1)
            .unwrap_or(1);

        Self {
            env: env_mode,
            listen_addr,
            api_upstream,
            static_root,
            media_cache_root,
            secret_key,
            edge_node_auth_secret,
            trusted_hosts,
            trust_proxy_headers,
            rate_limit_per_min,
            sse_max_inflight_per_ip,
            threads,
        }
    }

    pub fn is_dev_or_test(&self) -> bool {
        self.env.eq_ignore_ascii_case("development") || self.env.eq_ignore_ascii_case("test")
    }

    pub fn validate(&self) -> Result<(), String> {
        // Fail-closed for production, staging, or any mistyped non-dev environment.
        if !self.is_dev_or_test() {
            let trimmed = self.secret_key.trim();
            let lower = trimmed.to_ascii_lowercase();
            let is_placeholder = matches!(
                lower.as_str(),
                "change-me"
                    | "change-me-long-random"
                    | "secret"
                    | "password"
                    | "test-only-not-a-secret"
                    | "your-32-byte-hex-secret-key"
                    | "replace-with-32-byte-random-hex-secret"
            ) || lower.starts_with("your-")
                || lower.starts_with("replace-with-")
                || lower.starts_with("change-me");
            if trimmed.len() < 16 || is_placeholder {
                return Err(
                    "SECRET_KEY must be set to a strong random value (>=16 chars) outside development/test"
                        .to_string(),
                );
            }
        }
        Ok(())
    }

    pub fn is_host_allowed(&self, host_header: Option<&str>) -> bool {
        if self.trusted_hosts.is_empty() {
            return true;
        }
        let Some(raw) = host_header else {
            return false;
        };
        let host = strip_port(raw.trim());
        if host.is_empty() {
            return false;
        }
        self.trusted_hosts.iter().any(|allowed| {
            if allowed == "*" {
                return true;
            }
            if let Some(suffix) = allowed.strip_prefix('*') {
                // Wildcard `*.example.com` matches subdomains `sub.example.com`, not bare `example.com`.
                let host_b = host.as_bytes();
                let suffix_b = suffix.as_bytes();
                return suffix.starts_with('.')
                    && host_b.len() > suffix_b.len()
                    && host_b[host_b.len() - suffix_b.len()..].eq_ignore_ascii_case(suffix_b);
            }
            allowed.eq_ignore_ascii_case(host)
        })
    }
}

fn env_non_empty(key: &str, default: &str) -> String {
    env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default.to_string())
}

pub fn parse_trusted_hosts(raw: &str) -> Vec<String> {
    let mut hosts: Vec<String> = raw
        .split(',')
        .map(|s| strip_port(s.trim()).to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if hosts.is_empty() {
        return hosts;
    }
    for local in ["localhost", "127.0.0.1", "[::1]", "api"] {
        if !hosts.iter().any(|h| h == local) {
            hosts.push(local.to_string());
        }
    }
    hosts
}

fn strip_port(host: &str) -> &str {
    if host.starts_with('[') {
        let Some(end) = host.find(']') else {
            return "";
        };
        let rest = &host[end + 1..];
        if rest.is_empty() {
            return &host[..=end];
        }
        if let Some(port) = rest.strip_prefix(':') {
            if !port.is_empty() && port.parse::<u16>().is_ok() {
                return &host[..=end];
            }
        }
        return "";
    }
    match host.rsplit_once(':') {
        Some((name, port)) => {
            if !port.is_empty() && port.parse::<u16>().is_ok() {
                name
            } else {
                ""
            }
        }
        None => host,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_wildcard_and_ipv6_trusted_hosts() {
        let hosts = parse_trusted_hosts("*.streamkeeper.example");
        assert!(hosts.contains(&"[::1]".to_string()));
        let cfg = GatewayConfig {
            env: "production".to_string(),
            listen_addr: "0.0.0.0:80".to_string(),
            api_upstream: "api:8000".to_string(),
            static_root: PathBuf::from("/srv"),
            media_cache_root: PathBuf::from("/srv/media"),
            secret_key: "a-very-strong-random-secret-key-prod".to_string(),
            edge_node_auth_secret: String::new(),
            trusted_hosts: hosts,
            trust_proxy_headers: false,
            rate_limit_per_min: 180,
            sse_max_inflight_per_ip: 24,
            threads: 1,
        };
        assert!(cfg.is_host_allowed(Some("app.StreamKeeper.Example:443")));
        assert!(!cfg.is_host_allowed(Some("streamkeeper.example")));
        assert!(cfg.is_host_allowed(Some("[::1]:8080")));
        // Non-ASCII Host header must reject safely without UTF-8 slicing panic
        assert!(!cfg.is_host_allowed(Some("ééééééééééééééééééééé")));
    }
}
