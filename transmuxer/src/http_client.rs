//! Shared HTTP/TLS client pool (`reqwest` + `rustls` webpki roots).
//!
//! Sharing a single `reqwest::Client` per proxy configuration across all active
//! recording streams keeps root-certificate storage, TLS session caches, and
//! connection pools amortized across 30–50+ concurrent streams.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Proxy};

use crate::error::{Result, TransmuxError};

const MAX_CACHED_PROXY_CLIENTS: usize = 16;

/// Pool of reusable `reqwest::Client` instances shared across concurrent streams.
pub struct HttpClientPool {
    direct: Client,
    proxies: Mutex<HashMap<String, Client>>,
}

impl HttpClientPool {
    pub fn new() -> Result<Self> {
        let direct = build_client(None)?;
        Ok(Self {
            direct,
            proxies: Mutex::new(HashMap::new()),
        })
    }

    pub fn client_for_proxy(&self, proxy: Option<&str>) -> Result<Client> {
        let Some(raw_proxy) = proxy.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(self.direct.clone());
        };
        if let Ok(guard) = self.proxies.lock() {
            if let Some(existing) = guard.get(raw_proxy) {
                return Ok(existing.clone());
            }
        }
        let built = build_client(Some(raw_proxy))?;
        if let Ok(mut guard) = self.proxies.lock() {
            if guard.len() >= MAX_CACHED_PROXY_CLIENTS {
                guard.clear();
            }
            guard.insert(raw_proxy.to_owned(), built.clone());
        }
        Ok(built)
    }
}

pub fn build_client(proxy_url: Option<&str>) -> Result<Client> {
    let mut builder = Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .pool_max_idle_per_host(4)
        .pool_idle_timeout(Duration::from_secs(30))
        .tcp_keepalive(Duration::from_secs(15))
        .tcp_nodelay(true)
        .redirect(reqwest::redirect::Policy::limited(10));

    if let Some(p) = proxy_url {
        let parsed_proxy = Proxy::all(p)
            .map_err(|e| TransmuxError::InvalidArgument(format!("invalid proxy URL: {e}")))?;
        builder = builder.proxy(parsed_proxy);
    } else {
        // Ignore ambient proxy env vars unless explicitly passed per stream.
        builder = builder.no_proxy();
    }

    builder
        .build()
        .map_err(|e| TransmuxError::Http(format!("failed to initialize HTTP client: {e}")))
}

pub fn build_header_map(headers: &[(String, String)]) -> HeaderMap {
    let mut map = HeaderMap::new();
    for (k, v) in headers {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.trim().as_bytes()),
            HeaderValue::from_str(v.trim()),
        ) {
            map.insert(name, val);
        }
    }
    map
}

/// Restrict stream pulls to `http://` and `https://` (mirrors FFmpeg `-protocol_whitelist`).
pub fn validate_http_url(raw: &str) -> Result<url::Url> {
    let parsed = url::Url::parse(raw)
        .map_err(|e| TransmuxError::InvalidArgument(format!("invalid stream URL: {e}")))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        other => Err(TransmuxError::InvalidArgument(format!(
            "unsupported URL scheme '{other}' (only http/https allowed)"
        ))),
    }
}
