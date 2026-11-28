use crate::config::GatewayConfig;
use crate::limits::{check_node_upload_limit, EdgeLimiter};
use crate::signing::{current_unix_seconds, decode_path_key, parse_query_last, verify_media_access};
use crate::static_files::{
    apply_security_headers, media_cache_control, resolve_key_under_root, resolve_under_root,
    send_json_error, serve_file, StaticServeOpts,
};
use async_trait::async_trait;
use http::StatusCode;
use pingora_core::upstreams::peer::HttpPeer;
use pingora_error::{Error, ErrorType, OrErr, Result};
use pingora_http::{RequestHeader, ResponseHeader};
use pingora_limits::inflight::Guard;
use pingora_proxy::{ProxyHttp, Session};
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::lookup_host;
use tokio::sync::RwLock;

const DNS_CACHE_TTL: Duration = Duration::from_secs(15);

pub struct GatewayCtx {
    pub is_sse: bool,
    pub is_media: bool,
    pub _sse_guard: Option<Guard>,
}

pub struct StreamKeeperGateway {
    config: Arc<GatewayConfig>,
    limiter: Arc<EdgeLimiter>,
    upstream_cache: RwLock<Option<(SocketAddr, Instant)>>,
}

impl StreamKeeperGateway {
    pub fn new(config: GatewayConfig) -> Self {
        let limiter = Arc::new(EdgeLimiter::new(
            config.rate_limit_per_min,
            config.sse_max_inflight_per_ip,
        ));
        Self {
            config: Arc::new(config),
            limiter,
            upstream_cache: RwLock::new(None),
        }
    }

    async fn resolve_upstream(&self) -> Result<SocketAddr> {
        {
            let guard = self.upstream_cache.read().await;
            if let Some((addr, fetched_at)) = *guard {
                if fetched_at.elapsed() < DNS_CACHE_TTL {
                    return Ok(addr);
                }
            }
        }
        if let Ok(addr) = self.config.api_upstream.parse::<SocketAddr>() {
            let mut guard = self.upstream_cache.write().await;
            *guard = Some((addr, Instant::now()));
            return Ok(addr);
        }
        let mut addrs = lookup_host(&self.config.api_upstream)
            .await
            .or_err(ErrorType::ConnectProxyFailure, "upstream DNS lookup failed")?;
        let addr = addrs
            .next()
            .ok_or_else(|| Error::explain(ErrorType::ConnectProxyFailure, "upstream resolved to no addresses"))?;
        let mut guard = self.upstream_cache.write().await;
        *guard = Some((addr, Instant::now()));
        Ok(addr)
    }

    fn is_trusted_proxy_peer(ip: IpAddr) -> bool {
        match ip {
            IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
            IpAddr::V6(v6) => {
                v6.is_loopback() || ((v6.segments()[0] & 0xfe00) == 0xfc00)
            }
        }
    }

    fn client_ip(&self, session: &Session) -> String {
        let peer_ip = session
            .client_addr()
            .and_then(|sa| sa.as_inet())
            .map(|inet| inet.ip());
        let trust_forwarded =
            self.config.trust_proxy_headers || peer_ip.is_some_and(Self::is_trusted_proxy_peer);
        if trust_forwarded {
            let headers = &session.req_header().headers;
            if let Some(cf) = headers.get("cf-connecting-ip").and_then(|v| v.to_str().ok()) {
                let trimmed = cf.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
            if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
                if let Some(first) = xff.split(',').next().map(str::trim).filter(|s| !s.is_empty()) {
                    return first.to_string();
                }
            }
        }
        peer_ip
            .map(|ip| ip.to_string())
            .unwrap_or_else(|| "unknown".to_string())
    }
}

fn is_api_or_backend_route(path: &str) -> bool {
    path.starts_with("/api/")
        || path == "/healthz"
        || path == "/readyz"
        || path == "/metrics"
        || path == "/openapi.json"
        || path == "/docs"
        || path == "/redoc"
}

fn is_sse_path(path: &str) -> bool {
    path.starts_with("/api/v1/events/stream") || path.starts_with("/api/v1/system/logs/stream")
}

#[async_trait]
impl ProxyHttp for StreamKeeperGateway {
    type CTX = GatewayCtx;

    fn new_ctx(&self) -> Self::CTX {
        GatewayCtx {
            is_sse: false,
            is_media: false,
            _sse_guard: None,
        }
    }

    async fn request_filter(&self, session: &mut Session, ctx: &mut Self::CTX) -> Result<bool> {
        let req_method = session.req_header().method.clone();
        let path = session.req_header().uri.path().to_string();
        let raw_query = session
            .req_header()
            .uri
            .query()
            .unwrap_or("")
            .to_string();
        let host_hdr = session
            .req_header()
            .headers
            .get(http::header::HOST)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);

        if !self.config.is_host_allowed(host_hdr.as_deref()) {
            send_json_error(session, StatusCode::BAD_REQUEST, "Invalid host header", &[]).await?;
            return Ok(true);
        }

        // 1. Edge Upload Guard (mirrors NodeUploadLimitMiddleware)
        let content_len = session
            .req_header()
            .headers
            .get(http::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        if !check_node_upload_limit(&path, content_len.as_deref()) {
            send_json_error(session, StatusCode::PAYLOAD_TOO_LARGE, "Upload too large", &[]).await?;
            return Ok(true);
        }

        let client_ip = self.client_ip(session);
        let auth_hdr = session
            .req_header()
            .headers
            .get(http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let node_auth_hdr = session
            .req_header()
            .headers
            .get("x-node-auth")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);

        // 2. Edge Rate Limiter (pingora-limits)
        if let Err(limit_hit) = self.limiter.check_api_rate(
            &path,
            auth_hdr.as_deref(),
            node_auth_hdr.as_deref(),
            &client_ip,
        ) {
            let msg = format!(
                "Rate limit exceeded. Maximum {limit_hit} requests per minute. Please retry after 60s."
            );
            send_json_error(
                session,
                StatusCode::TOO_MANY_REQUESTS,
                &msg,
                &[("Retry-After", "60")],
            )
            .await?;
            return Ok(true);
        }

        // 3. SSE Inflight concurrency guard (pingora-limits)
        if is_sse_path(&path) {
            ctx.is_sse = true;
            match self.limiter.acquire_sse_guard(&path, &client_ip) {
                Ok(guard) => ctx._sse_guard = guard,
                Err(_) => {
                    send_json_error(
                        session,
                        StatusCode::TOO_MANY_REQUESTS,
                        "Too many concurrent SSE streams",
                        &[("Retry-After", "10")],
                    )
                    .await?;
                    return Ok(true);
                }
            }
            return Ok(false);
        }

        // 4. Backend REST / health / docs routes -> upstream FastAPI
        if is_api_or_backend_route(&path) {
            return Ok(false);
        }

        // 5. /media/* -> Verify HMAC-SHA256 IN-PROCESS (0 HTTP hop to Python!).
        //    Cache HIT (non-.m3u8, non-dl=1) is served directly from disk with Range 206.
        //    Cache MISS / .m3u8 / dl=1 is forwarded straight to FastAPI.
        if path.starts_with("/media/") {
            ctx.is_media = true;
            if path == "/media/media-auth" {
                return Ok(false);
            }
            let Some(clean_key) = decode_path_key(&path) else {
                send_json_error(session, StatusCode::FORBIDDEN, "invalid or expired link", &[])
                    .await?;
                return Ok(true);
            };
            let query = parse_query_last(&raw_query);
            if !verify_media_access(
                &clean_key,
                &query,
                node_auth_hdr.as_deref(),
                &self.config.secret_key,
                &self.config.edge_node_auth_secret,
                current_unix_seconds(),
            ) {
                send_json_error(session, StatusCode::FORBIDDEN, "invalid or expired link", &[])
                    .await?;
                return Ok(true);
            }

            let is_manifest = clean_key.to_ascii_lowercase().ends_with(".m3u8");
            let is_download = matches!(query.get("dl").map(String::as_str), Some("1" | "true"));
            let is_get_or_head = req_method == http::Method::GET || req_method == http::Method::HEAD;

            if is_get_or_head && !is_manifest && !is_download {
                if let Some(cache_path) =
                    resolve_key_under_root(&self.config.media_cache_root, &clean_key)
                {
                    let cc = media_cache_control(&cache_path);
                    let served = serve_file(
                        session,
                        &cache_path,
                        StaticServeOpts {
                            cache_control: cc,
                            allow_precompressed: false,
                            add_vary_accept_encoding: false,
                            media_source_header: Some("local-cache"),
                        },
                    )
                    .await?;
                    if served {
                        return Ok(true);
                    }
                }
            }
            return Ok(false);
        }

        // 6. Static SPA & Assets (GET/HEAD only)
        if req_method != http::Method::GET && req_method != http::Method::HEAD {
            send_json_error(session, StatusCode::NOT_FOUND, "Not found", &[]).await?;
            return Ok(true);
        }

        if path.starts_with("/assets/") {
            let served = match resolve_under_root(&self.config.static_root, &path) {
                Some(disk_path) => {
                    serve_file(
                        session,
                        &disk_path,
                        StaticServeOpts {
                            cache_control: "public, max-age=31536000, immutable",
                            allow_precompressed: true,
                            add_vary_accept_encoding: true,
                            media_source_header: None,
                        },
                    )
                    .await?
                }
                None => false,
            };
            if !served {
                // Never fall back missing hashed /assets/* to index.html
                send_json_error(session, StatusCode::NOT_FOUND, "Asset not found", &[]).await?;
            }
            return Ok(true);
        }

        if path.starts_with("/fonts/") {
            let served = match resolve_under_root(&self.config.static_root, &path) {
                Some(disk_path) => {
                    serve_file(
                        session,
                        &disk_path,
                        StaticServeOpts {
                            cache_control: "public, max-age=604800",
                            allow_precompressed: false,
                            add_vary_accept_encoding: false,
                            media_source_header: None,
                        },
                    )
                    .await?
                }
                None => false,
            };
            if !served {
                send_json_error(session, StatusCode::NOT_FOUND, "Font not found", &[]).await?;
            }
            return Ok(true);
        }

        if path == "/favicon.svg" || path == "/favicon.ico" {
            if let Some(disk_path) = resolve_under_root(&self.config.static_root, &path) {
                if serve_file(
                    session,
                    &disk_path,
                    StaticServeOpts {
                        cache_control: "public, max-age=604800",
                        allow_precompressed: false,
                        add_vary_accept_encoding: false,
                        media_source_header: None,
                    },
                )
                .await?
                {
                    return Ok(true);
                }
            }
        }

        // Everything else -> try direct static file in /srv, else SPA fallback /srv/index.html
        if path != "/" {
            if let Some(disk_path) = resolve_under_root(&self.config.static_root, &path) {
                if serve_file(
                    session,
                    &disk_path,
                    StaticServeOpts {
                        cache_control: "no-cache",
                        allow_precompressed: true,
                        add_vary_accept_encoding: true,
                        media_source_header: None,
                    },
                )
                .await?
                {
                    return Ok(true);
                }
            }
        }

        let index_path = self.config.static_root.join("index.html");
        if !serve_file(
            session,
            &index_path,
            StaticServeOpts {
                cache_control: "no-cache",
                allow_precompressed: true,
                add_vary_accept_encoding: true,
                media_source_header: None,
            },
        )
        .await?
        {
            send_json_error(session, StatusCode::NOT_FOUND, "index.html not found", &[]).await?;
        }
        Ok(true)
    }

    async fn upstream_peer(
        &self,
        _session: &mut Session,
        ctx: &mut Self::CTX,
    ) -> Result<Box<HttpPeer>> {
        let addr = self.resolve_upstream().await?;
        let mut peer = HttpPeer::new(addr, false, String::new());
        peer.options.connection_timeout = Some(Duration::from_secs(5));
        peer.options.write_timeout = Some(Duration::from_secs(60));
        if ctx.is_sse || ctx.is_media {
            // Long-lived SSE streams and cold Telegram downloads must never time out on idle read.
            peer.options.read_timeout = None;
        } else {
            peer.options.read_timeout = Some(Duration::from_secs(60));
        }
        Ok(Box::new(peer))
    }

    fn fail_to_connect(
        &self,
        _session: &mut Session,
        _peer: &HttpPeer,
        _ctx: &mut Self::CTX,
        mut e: Box<Error>,
    ) -> Box<Error> {
        if let Ok(mut guard) = self.upstream_cache.try_write() {
            *guard = None;
        }
        e.set_retry(true);
        e
    }

    async fn upstream_request_filter(
        &self,
        session: &mut Session,
        upstream_request: &mut RequestHeader,
        _ctx: &mut Self::CTX,
    ) -> Result<()> {
        let client_ip = self.client_ip(session);
        upstream_request.insert_header("X-Forwarded-For", client_ip)?;
        Ok(())
    }

    async fn response_filter(
        &self,
        _session: &mut Session,
        upstream_response: &mut ResponseHeader,
        ctx: &mut Self::CTX,
    ) -> Result<()> {
        apply_security_headers(upstream_response)?;
        if ctx.is_sse {
            upstream_response.insert_header("X-Accel-Buffering", "no")?;
            upstream_response.insert_header("Cache-Control", "no-cache")?;
        }
        Ok(())
    }
}
