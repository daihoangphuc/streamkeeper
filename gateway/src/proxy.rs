use crate::config::GatewayConfig;
use crate::limits::{
    check_node_upload_limit, has_unsafe_api_path, max_upload_bytes, normalize_collapsed_path,
    EdgeLimiter,
};
use bytes::Bytes;
use crate::signing::{
    current_unix_seconds, decode_path_key, parse_media_query, verify_media_access_parts,
};
use crate::static_files::{
    apply_security_headers, media_cache_control, resolve_under_root, send_json_body,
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
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::lookup_host;
use tokio::sync::RwLock;

const DNS_CACHE_TTL: Duration = Duration::from_secs(15);

pub struct GatewayCtx {
    pub is_sse: bool,
    pub is_media: bool,
    pub is_progressive_hls_seg: bool,
    pub is_docs: bool,
    pub is_node_upload: bool,
    pub upload_max_bytes: Option<u64>,
    pub upload_bytes_seen: u64,
    pub connect_retries: u8,
    pub trust_forwarded: bool,
    pub client_ip: Option<String>,
    pub _sse_guard: Option<Guard>,
}

pub struct StreamKeeperGateway {
    config: Arc<GatewayConfig>,
    limiter: Arc<EdgeLimiter>,
    index_path: PathBuf,
    canonical_static_root: Option<PathBuf>,
    canonical_media_root: Option<PathBuf>,
    has_static_frontend: bool,
    static_upstream_addr: Option<SocketAddr>,
    upstream_cache: RwLock<Option<(SocketAddr, Instant)>>,
}

impl StreamKeeperGateway {
    pub fn new(config: GatewayConfig) -> Self {
        let limiter = Arc::new(EdgeLimiter::new(
            config.rate_limit_per_min,
            config.sse_max_inflight_per_ip,
        ));
        let index_path = config.static_root.join("index.html");
        let canonical_static_root = std::fs::canonicalize(&config.static_root).ok();
        let canonical_media_root = std::fs::canonicalize(&config.media_cache_root).ok();
        let has_static_frontend = index_path.is_file();
        let static_upstream_addr = config.api_upstream.parse::<SocketAddr>().ok();
        Self {
            config: Arc::new(config),
            limiter,
            index_path,
            canonical_static_root,
            canonical_media_root,
            has_static_frontend,
            static_upstream_addr,
            upstream_cache: RwLock::new(None),
        }
    }

    async fn resolve_upstream(&self) -> Result<SocketAddr> {
        if let Some(addr) = self.static_upstream_addr {
            return Ok(addr);
        }
        {
            let guard = self.upstream_cache.read().await;
            if let Some((addr, fetched_at)) = *guard {
                if fetched_at.elapsed() < DNS_CACHE_TTL {
                    return Ok(addr);
                }
            }
        }
        let addrs: Vec<SocketAddr> = lookup_host(&self.config.api_upstream)
            .await
            .or_err(ErrorType::ConnectProxyFailure, "upstream DNS lookup failed")?
            .collect();
        let addr = addrs
            .iter()
            .copied()
            .find(SocketAddr::is_ipv4)
            .or_else(|| addrs.into_iter().next())
            .ok_or_else(|| {
                Error::explain(
                    ErrorType::ConnectProxyFailure,
                    "upstream resolved to no addresses",
                )
            })?;
        let mut guard = self.upstream_cache.write().await;
        *guard = Some((addr, Instant::now()));
        Ok(addr)
    }

    fn is_trusted_proxy_peer(ip: IpAddr) -> bool {
        // Only trust loopback by default when TRUST_PROXY_HEADERS=false.
        // Blanket RFC1918/ULA trust would trust Docker bridge NAT (172.16.0.0/12).
        match ip.to_canonical() {
            IpAddr::V4(v4) => v4.is_loopback(),
            IpAddr::V6(v6) => v6.is_loopback(),
        }
    }

    fn is_internal_hop_ip(ip: IpAddr) -> bool {
        match ip.to_canonical() {
            IpAddr::V4(v4) => {
                let octets = v4.octets();
                let is_cgnat = octets[0] == 100 && (octets[1] & 0xc0) == 64;
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || is_cgnat
            }
            IpAddr::V6(v6) => {
                v6.is_loopback()
                    || v6.is_unique_local()
                    || v6.is_unicast_link_local()
                    || v6.is_unspecified()
            }
        }
    }

    fn resolve_client_ip(&self, session: &Session) -> (String, bool) {
        let peer_ip = session
            .client_addr()
            .and_then(|sa| sa.as_inet())
            .map(|inet| inet.ip());
        let trust_forwarded =
            self.config.trust_proxy_headers || peer_ip.is_some_and(Self::is_trusted_proxy_peer);
        if trust_forwarded {
            let headers = &session.req_header().headers;
            // Read all CF-Connecting-IP headers and use only when unambiguous (single header)
            // or fall back to right-to-left X-Forwarded-For across ALL XFF headers.
            let mut cf_vals = headers.get_all("cf-connecting-ip").iter();
            if let (Some(cf_hdr), None) = (cf_vals.next(), cf_vals.next()) {
                if let Ok(cf) = cf_hdr.to_str() {
                    if let Ok(parsed) = cf.trim().parse::<IpAddr>() {
                        return (parsed.to_string(), true);
                    }
                }
            }
            let mut fallback_ip: Option<IpAddr> = None;
            let xff_headers: Vec<&str> = headers
                .get_all("x-forwarded-for")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .collect();
            for xff in xff_headers.into_iter().rev() {
                for raw_part in xff.rsplit(',') {
                    if let Ok(parsed) = raw_part.trim().parse::<IpAddr>() {
                        if fallback_ip.is_none() {
                            fallback_ip = Some(parsed);
                        }
                        if !Self::is_internal_hop_ip(parsed) {
                            return (parsed.to_string(), true);
                        }
                    }
                }
            }
            if let Some(ip) = fallback_ip {
                return (ip.to_string(), true);
            }
        }
        (
            peer_ip
                .map(|ip| ip.to_string())
                .unwrap_or_else(|| "unknown".to_string()),
            trust_forwarded,
        )
    }
}

fn is_docs_route(path: &str) -> bool {
    path == "/docs" || path == "/redoc" || path == "/docs/oauth2-redirect"
}

fn is_docs_prefix(path: &str) -> bool {
    is_docs_route(path) || path.starts_with("/docs/") || path.starts_with("/redoc/")
}

fn is_api_or_backend_route(path: &str) -> bool {
    path.starts_with("/api/")
        || path == "/healthz"
        || path == "/readyz"
        || path == "/metrics"
        || path == "/openapi.json"
        || is_docs_prefix(path)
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
            is_progressive_hls_seg: false,
            is_docs: false,
            is_node_upload: false,
            upload_max_bytes: None,
            upload_bytes_seen: 0,
            connect_retries: 0,
            trust_forwarded: false,
            client_ip: None,
            _sse_guard: None,
        }
    }

    async fn request_filter(&self, session: &mut Session, ctx: &mut Self::CTX) -> Result<bool> {
        // 0. Host header validation (zero-alloc borrow)
        let host_ok = {
            let host = session
                .req_header()
                .headers
                .get(http::header::HOST)
                .and_then(|v| v.to_str().ok());
            self.config.is_host_allowed(host)
        };
        if !host_ok {
            send_json_error(session, StatusCode::BAD_REQUEST, "Invalid host header", &[]).await?;
            return Ok(true);
        }

        // 0.5. Reject path-traversal / dot-segment / encoded-slash smuggling on ALL backend & media routes
        let (norm_path, unsafe_api_path) = {
            let raw_path = session.req_header().uri.path();
            let norm = normalize_collapsed_path(raw_path);
            let guarded = is_api_or_backend_route(&norm) || norm.starts_with("/media/");
            (norm, guarded && has_unsafe_api_path(raw_path))
        };
        if unsafe_api_path {
            send_json_error(session, StatusCode::BAD_REQUEST, "Invalid request path", &[]).await?;
            return Ok(true);
        }

        // 1. Edge Upload Guard (Content-Length check + streaming body limit for Transfer-Encoding: chunked)
        ctx.upload_max_bytes = max_upload_bytes(&norm_path);
        ctx.is_node_upload = matches!(
            norm_path.as_str(),
            "/api/v1/nodes/upload-segment"
                | "/api/v1/nodes/upload-export-file"
                | "/api/v1/nodes/upload-manifest"
        );
        let upload_ok = {
            let req = session.req_header();
            let content_len = req
                .headers
                .get(http::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok());
            check_node_upload_limit(&norm_path, content_len)
        };
        if !upload_ok {
            send_json_error(
                session,
                StatusCode::PAYLOAD_TOO_LARGE,
                "Upload too large",
                &[],
            )
            .await?;
            return Ok(true);
        }

        let path = norm_path.as_str();
        let needs_upstream_or_rate = is_api_or_backend_route(path) || path.starts_with("/media/");

        if needs_upstream_or_rate {
            let (client_ip, trust_forwarded) = self.resolve_client_ip(session);
            ctx.trust_forwarded = trust_forwarded;

            let rate_err = {
                let req = session.req_header();
                let auth = req
                    .headers
                    .get(http::header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok());
                let node_auth = req.headers.get("x-node-auth").and_then(|v| v.to_str().ok());
                self.limiter
                    .check_api_rate(path, auth, node_auth, &client_ip)
                    .err()
            };
            if let Some(limit_hit) = rate_err {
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

            if is_sse_path(path) {
                ctx.is_sse = true;
                let sse_res = self.limiter.acquire_sse_guard(path, &client_ip);
                ctx.client_ip = Some(client_ip);
                match sse_res {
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

            ctx.client_ip = Some(client_ip);

            if is_api_or_backend_route(path) {
                if is_docs_route(path) {
                    ctx.is_docs = true;
                }
                return Ok(false);
            }

            // 5. /media/* -> Verify HMAC-SHA256 IN-PROCESS (0 HTTP hop to Python!).
            ctx.is_media = true;
            if path == "/media/media-auth" {
                send_json_error(session, StatusCode::NOT_FOUND, "Not found", &[]).await?;
                return Ok(true);
            }

            enum MediaAction {
                Deny,
                ServeCache(PathBuf, String),
                ProxyUpstream,
            }

            let action = {
                let req = session.req_header();
                let req_path = req.uri.path();
                let raw_query = req.uri.query().unwrap_or("");
                let node_auth = req.headers.get("x-node-auth").and_then(|v| v.to_str().ok());
                let is_get_or_head =
                    req.method == http::Method::GET || req.method == http::Method::HEAD;

                match decode_path_key(req_path) {
                    None => MediaAction::Deny,
                    Some(clean_key) => {
                        let params = parse_media_query(raw_query);
                        let effective_edge_secret = if !self.config.is_dev_or_test() {
                            ""
                        } else {
                            self.config.edge_node_auth_secret.as_str()
                        };
                        if !verify_media_access_parts(
                            &clean_key,
                            params.exp.as_deref(),
                            params.sig.as_deref(),
                            params.p.as_deref(),
                            params.dl.as_deref(),
                            params.r.as_deref(),
                            params.m.as_deref(),
                            params.v.as_deref(),
                            node_auth,
                            &self.config.secret_key,
                            effective_edge_secret,
                            current_unix_seconds(),
                        ) {
                            MediaAction::Deny
                        } else {
                            let key_bytes = clean_key.as_bytes();
                            let is_manifest = key_bytes.len() >= 5
                                && key_bytes[key_bytes.len() - 5..].eq_ignore_ascii_case(b".m3u8");
                            let is_hls_seg = (key_bytes.len() >= 3
                                && key_bytes[key_bytes.len() - 3..].eq_ignore_ascii_case(b".ts"))
                                || (key_bytes.len() >= 4
                                    && key_bytes[key_bytes.len() - 4..]
                                        .eq_ignore_ascii_case(b".m4s"));
                            let is_download = matches!(params.dl.as_deref(), Some("1" | "true"));
                            let is_get = req.method == http::Method::GET;
                            let has_range = req.headers.contains_key(http::header::RANGE);
                            ctx.is_progressive_hls_seg =
                                is_get && !has_range && !is_download && is_hls_seg;
                            if is_get_or_head && !is_manifest && !is_download {
                                if let Some(cache_path) =
                                    resolve_under_root(&self.config.media_cache_root, &clean_key)
                                {
                                    let exp_unix = params.exp.as_deref().and_then(|v| v.trim().parse::<i64>().ok());
                                    let cc = media_cache_control(
                                        &cache_path,
                                        exp_unix,
                                        current_unix_seconds(),
                                    );
                                    MediaAction::ServeCache(cache_path, cc)
                                } else {
                                    MediaAction::ProxyUpstream
                                }
                            } else {
                                MediaAction::ProxyUpstream
                            }
                        }
                    }
                }
            };

            return match action {
                MediaAction::Deny => {
                    send_json_error(
                        session,
                        StatusCode::FORBIDDEN,
                        "invalid or expired link",
                        &[],
                    )
                    .await?;
                    Ok(true)
                }
                MediaAction::ServeCache(cache_path, cc) => {
                    let served = serve_file(
                        session,
                        &cache_path,
                        StaticServeOpts {
                            cache_control: &cc,
                            allow_precompressed: false,
                            media_source_header: Some("local-cache"),
                            allowed_root: self.canonical_media_root.as_deref(),
                            raw_root: &self.config.media_cache_root,
                        },
                    )
                    .await?;
                    Ok(served)
                }
                MediaAction::ProxyUpstream => Ok(false),
            };
        }

        // 6. Static SPA & Assets (GET/HEAD only) or API-only mode when no index.html is present
        let (is_get, is_head) = {
            let req = session.req_header();
            (
                req.method == http::Method::GET,
                req.method == http::Method::HEAD,
            )
        };
        let path_owned = norm_path;
        if !(is_get || is_head) {
            send_json_error(session, StatusCode::NOT_FOUND, "Not found", &[]).await?;
            return Ok(true);
        }

        if !self.has_static_frontend {
            if path_owned == "/" {
                send_json_body(
                    session,
                    StatusCode::OK,
                    r#"{"status":"ok","service":"streamkeeper-gateway","mode":"api-only"}"#,
                    is_head,
                )
                .await?;
            } else {
                send_json_error(session, StatusCode::NOT_FOUND, "Not found", &[]).await?;
            }
            return Ok(true);
        }

        if path_owned.starts_with("/assets/") {
            let served = match resolve_under_root(&self.config.static_root, &path_owned) {
                Some(disk_path) => {
                    serve_file(
                        session,
                        &disk_path,
                        StaticServeOpts {
                            cache_control: "public, max-age=31536000, immutable",
                            allow_precompressed: true,
                            media_source_header: None,
                            allowed_root: self.canonical_static_root.as_deref(),
                            raw_root: &self.config.static_root,
                        },
                    )
                    .await?
                }
                None => false,
            };
            if !served {
                send_json_error(session, StatusCode::NOT_FOUND, "Asset not found", &[]).await?;
            }
            return Ok(true);
        }

        if path_owned.starts_with("/fonts/") {
            let served = match resolve_under_root(&self.config.static_root, &path_owned) {
                Some(disk_path) => {
                    serve_file(
                        session,
                        &disk_path,
                        StaticServeOpts {
                            cache_control: "public, max-age=31536000, immutable",
                            allow_precompressed: false,
                            media_source_header: None,
                            allowed_root: self.canonical_static_root.as_deref(),
                            raw_root: &self.config.static_root,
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

        if path_owned == "/logo.svg" || path_owned == "/logo-icon.svg" {
            if let Some(disk_path) = resolve_under_root(&self.config.static_root, &path_owned) {
                if serve_file(
                    session,
                    &disk_path,
                    StaticServeOpts {
                        cache_control: "public, max-age=2592000",
                        allow_precompressed: true,
                        media_source_header: None,
                        allowed_root: self.canonical_static_root.as_deref(),
                        raw_root: &self.config.static_root,
                    },
                )
                .await?
                {
                    return Ok(true);
                }
            }
        }

        if path_owned == "/favicon.svg" || path_owned == "/favicon.ico" {
            if let Some(disk_path) = resolve_under_root(&self.config.static_root, &path_owned) {
                if serve_file(
                    session,
                    &disk_path,
                    StaticServeOpts {
                        cache_control: "public, max-age=604800",
                        allow_precompressed: false,
                        media_source_header: None,
                        allowed_root: self.canonical_static_root.as_deref(),
                        raw_root: &self.config.static_root,
                    },
                )
                .await?
                {
                    return Ok(true);
                }
            }
        }

        if path_owned != "/" {
            if let Some(disk_path) = resolve_under_root(&self.config.static_root, &path_owned) {
                if serve_file(
                    session,
                    &disk_path,
                    StaticServeOpts {
                        cache_control: "no-cache",
                        allow_precompressed: true,
                        media_source_header: None,
                        allowed_root: self.canonical_static_root.as_deref(),
                        raw_root: &self.config.static_root,
                    },
                )
                .await?
                {
                    return Ok(true);
                }
            }
        }

        if !serve_file(
            session,
            &self.index_path,
            StaticServeOpts {
                cache_control: "no-cache",
                allow_precompressed: true,
                media_source_header: None,
                allowed_root: self.canonical_static_root.as_deref(),
                raw_root: &self.config.static_root,
            },
        )
        .await?
        {
            send_json_error(session, StatusCode::NOT_FOUND, "index.html not found", &[]).await?;
        }
        Ok(true)
    }

    async fn request_body_filter(
        &self,
        session: &mut Session,
        body: &mut Option<Bytes>,
        _end_of_stream: bool,
        ctx: &mut Self::CTX,
    ) -> Result<()> {
        if let (Some(max_bytes), Some(chunk)) = (ctx.upload_max_bytes, body.as_ref()) {
            ctx.upload_bytes_seen = ctx.upload_bytes_seen.saturating_add(chunk.len() as u64);
            if ctx.upload_bytes_seen > max_bytes {
                session.set_keepalive(None);
                return Error::e_explain(
                    ErrorType::HTTPStatus(413),
                    "Request body exceeded gateway upload limit",
                );
            }
        }
        Ok(())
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
        // Recycle pooled keep-alive sockets slightly below Uvicorn's 30s keep-alive
        // timeout to avoid half-closed socket races (spurious 502s under load).
        peer.options.idle_timeout = Some(Duration::from_secs(25));
        if ctx.is_node_upload {
            peer.options.read_timeout = Some(Duration::from_secs(600));
        } else if ctx.is_sse {
            // Backend SSE heartbeat fires every 10s; 120s bounds stuck/half-open sockets.
            peer.options.read_timeout = Some(Duration::from_secs(120));
        } else if ctx.is_media {
            peer.options.read_timeout = Some(Duration::from_secs(180));
        } else {
            peer.options.read_timeout = Some(Duration::from_secs(60));
        }
        Ok(Box::new(peer))
    }

    fn fail_to_connect(
        &self,
        session: &mut Session,
        _peer: &HttpPeer,
        ctx: &mut Self::CTX,
        mut e: Box<Error>,
    ) -> Box<Error> {
        if let Ok(mut guard) = self.upstream_cache.try_write() {
            *guard = None;
        }
        if ctx.connect_retries == 0 && session.req_header().method.is_safe() {
            ctx.connect_retries = 1;
            e.set_retry(true);
        }
        e
    }

    async fn upstream_request_filter(
        &self,
        session: &mut Session,
        upstream_request: &mut RequestHeader,
        ctx: &mut Self::CTX,
    ) -> Result<()> {
        let (client_ip, trust_forwarded) = match ctx.client_ip.as_deref() {
            Some(ip) => (ip.to_string(), ctx.trust_forwarded),
            None => self.resolve_client_ip(session),
        };
        // Always strip client forwarding headers that could diverge from Pingora's
        // authoritative `client_ip` resolution, and only keep validated host/proto
        // forwarding headers when the peer is trusted.
        upstream_request.remove_header("cf-connecting-ip");
        upstream_request.remove_header("x-real-ip");
        upstream_request.remove_header("forwarded");
        upstream_request.remove_header("true-client-ip");
        let xfh_valid = trust_forwarded
            && upstream_request
                .headers
                .get("x-forwarded-host")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|h| self.config.is_host_allowed(Some(h)));
        if !xfh_valid {
            upstream_request.remove_header("x-forwarded-host");
        }
        if !trust_forwarded {
            upstream_request.remove_header("x-forwarded-proto");
        }
        upstream_request.insert_header("X-Forwarded-For", client_ip)?;
        if ctx.is_media {
            if ctx.is_progressive_hls_seg {
                upstream_request.insert_header("x-sk-progressive", "1")?;
            } else {
                upstream_request.remove_header("x-sk-progressive");
            }
        }
        Ok(())
    }

    async fn response_filter(
        &self,
        _session: &mut Session,
        upstream_response: &mut ResponseHeader,
        ctx: &mut Self::CTX,
    ) -> Result<()> {
        apply_security_headers(upstream_response, !ctx.is_docs)?;
        if ctx.is_sse {
            upstream_response.insert_header("X-Accel-Buffering", "no")?;
            upstream_response.insert_header("Cache-Control", "no-cache")?;
        }
        Ok(())
    }
}
