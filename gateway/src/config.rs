use std::env;
use std::path::PathBuf;

#[derive(Clone, Debug)]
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

    pub fn validate(&self) -> Result<(), String> {
        if self.env.eq_ignore_ascii_case("production") {
            let trimmed = self.secret_key.trim();
            if trimmed.len() < 16
                || matches!(
                    trimmed,
                    "change-me"
                        | "change-me-long-random"
                        | "secret"
                        | "password"
                        | "test-only-not-a-secret"
                )
            {
                return Err(
                    "SECRET_KEY must be set to a strong random value (>=16 chars) in production"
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
        let host = strip_port(raw.trim()).to_ascii_lowercase();
        if host.is_empty() {
            return false;
        }
        self.trusted_hosts
            .iter()
            .any(|allowed| allowed == "*" || allowed == &host)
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
    for local in ["localhost", "127.0.0.1", "api"] {
        if !hosts.iter().any(|h| h == local) {
            hosts.push(local.to_string());
        }
    }
    hosts
}

fn strip_port(host: &str) -> &str {
    if host.starts_with('[') {
        if let Some(end) = host.find(']') {
            return &host[..=end];
        }
        return host;
    }
    match host.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => host,
    }
}
