use hmac::{Hmac, Mac};
use pingora_core::server::configuration::ServerConf;
use pingora_core::server::Server;
use pingora_proxy::http_proxy_service;
use sha2::Sha256;
use std::collections::HashMap;
use std::net::TcpListener as StdTcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use streamkeeper_gateway::config::GatewayConfig;
use streamkeeper_gateway::proxy::StreamKeeperGateway;
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

type HmacSha256 = Hmac<Sha256>;

fn sign(msg: &str, secret: &str) -> String {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(msg.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

fn free_port() -> u16 {
    let listener = StdTcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

struct HttpResp {
    status: u16,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn send_http(port: u16, req: &str) -> HttpResp {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(req.as_bytes()).await.unwrap();

    let mut raw = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), stream.read_to_end(&mut raw))
        .await
        .expect("timed out reading HTTP response from Pingora gateway")
        .unwrap();
    parse_http_response(&raw)
}

fn parse_http_response(raw: &[u8]) -> HttpResp {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .unwrap_or_else(|| {
            panic!(
                "HTTP response missing header terminator; raw={:?}",
                String::from_utf8_lossy(raw)
            )
        });
    let head_str = String::from_utf8_lossy(&raw[..split]);
    let mut lines = head_str.split("\r\n");
    let status_line = lines.next().unwrap();
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let body_raw = &raw[split + 4..];
    let body = if headers
        .get("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"))
    {
        decode_chunked(body_raw)
    } else {
        body_raw.to_vec()
    };
    HttpResp {
        status,
        headers,
        body,
    }
}

fn decode_chunked(mut data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(pos) = data.windows(2).position(|w| w == b"\r\n") {
        let size_hex = std::str::from_utf8(&data[..pos]).unwrap_or("0").trim();
        let size = usize::from_str_radix(size_hex, 16).unwrap_or(0);
        data = &data[pos + 2..];
        if size == 0 {
            break;
        }
        let take = size.min(data.len());
        out.extend_from_slice(&data[..take]);
        data = &data[take..];
        if data.starts_with(b"\r\n") {
            data = &data[2..];
        }
    }
    out
}

async fn spawn_mock_upstream() -> (u16, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = hits.clone();

    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let hits_req = hits_clone.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(&mut sock);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                    return;
                }
                let mut sk_progressive = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        if k.eq_ignore_ascii_case("x-sk-progressive") {
                            sk_progressive = v.trim().to_string();
                        }
                    }
                }
                let path = req_line.split_whitespace().nth(1).unwrap_or("/");
                hits_req.fetch_add(1, Ordering::SeqCst);

                if path.starts_with("/api/v1/events/stream") {
                    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
                    let _ = sock.write_all(head.as_bytes()).await;
                    let chunk1 = b"data: {\"ping\":1}\n\n";
                    let header1 = format!("{:x}\r\n", chunk1.len());
                    let _ = sock.write_all(header1.as_bytes()).await;
                    let _ = sock.write_all(chunk1).await;
                    let _ = sock.write_all(b"\r\n").await;
                    let _ = sock.flush().await;

                    tokio::time::sleep(Duration::from_millis(300)).await;
                    let chunk2 = b"data: {\"ping\":2}\n\n";
                    let header2 = format!("{:x}\r\n", chunk2.len());
                    let _ = sock.write_all(header2.as_bytes()).await;
                    let _ = sock.write_all(chunk2).await;
                    let _ = sock.write_all(b"\r\n0\r\n\r\n").await;
                    let _ = sock.flush().await;
                } else if path.starts_with("/media/") {
                    let body = format!("UPSTREAM:{path}");
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nServer: uvicorn\r\nX-Upstream-Progressive: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        sk_progressive,
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                } else {
                    let body = format!("{{\"ok\":true,\"path\":\"{path}\"}}");
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nServer: uvicorn\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            });
        }
    });

    (port, hits)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_pingora_gateway_end_to_end_behaviors() {
    let dir = TempDir::new().unwrap();
    let srv_root = dir.path().join("srv");
    let media_root = dir.path().join("media");
    std::fs::create_dir_all(srv_root.join("assets")).unwrap();
    std::fs::create_dir_all(srv_root.join("fonts")).unwrap();
    std::fs::create_dir_all(media_root.join("tiktok/alice/sess1")).unwrap();

    // SPA index.html + precompressed variants
    std::fs::write(srv_root.join("index.html"), b"<html>raw-index</html>").unwrap();
    std::fs::write(srv_root.join("index.html.br"), b"BR-INDEX").unwrap();
    std::fs::write(srv_root.join("index.html.zst"), b"ZST-INDEX").unwrap();
    std::fs::write(srv_root.join("index.html.gz"), b"GZ-INDEX").unwrap();

    // Hashed asset + font
    std::fs::write(srv_root.join("assets/app-123.js"), b"console.log(1);").unwrap();
    std::fs::write(srv_root.join("assets/app-123.js.br"), b"BR-ASSET").unwrap();
    std::fs::write(srv_root.join("fonts/plex.woff2"), b"WOFF2BYTES").unwrap();
    std::fs::write(srv_root.join("fonts/plex.woff2.br"), b"SHOULD-NOT-USE").unwrap();

    // Media cache file
    std::fs::write(
        media_root.join("tiktok/alice/sess1/seg_00000.ts"),
        b"0123456789",
    )
    .unwrap();

    let (upstream_port, upstream_hits) = spawn_mock_upstream().await;
    let gw_port = free_port();
    let secret = "integration-secret-key";

    let config = GatewayConfig {
        env: "test".to_string(),
        listen_addr: format!("127.0.0.1:{gw_port}"),
        api_upstream: format!("127.0.0.1:{upstream_port}"),
        static_root: srv_root,
        media_cache_root: media_root,
        secret_key: secret.to_string(),
        edge_node_auth_secret: "node-secret-abc".to_string(),
        trusted_hosts: vec!["localhost".to_string(), "127.0.0.1".to_string()],
        trust_proxy_headers: false,
        rate_limit_per_min: 4,
        sse_max_inflight_per_ip: 2,
        threads: 1,
    };

    // Fail-fast production secret validation check
    let mut weak_prod = config.clone();
    weak_prod.env = "production".to_string();
    weak_prod.secret_key = "change-me".to_string();
    assert!(weak_prod.validate().is_err());
    weak_prod.secret_key = "your-32-byte-hex-secret-key".to_string();
    assert!(weak_prod.validate().is_err());
    weak_prod.secret_key = "a-very-strong-random-secret-key-for-prod".to_string();
    assert!(weak_prod.validate().is_ok());

    std::thread::spawn(move || {
        let conf = ServerConf {
            threads: config.threads,
            ..Default::default()
        };
        let mut server = Server::new_with_opt_and_conf(None, conf);
        server.bootstrap();
        let listen = config.listen_addr.clone();
        let mut svc = http_proxy_service(&server.configuration, StreamKeeperGateway::new(config));
        svc.add_tcp(&listen);
        server.add_service(svc);
        server.run_forever();
    });

    // Wait until gateway TCP port accepts connections
    for _ in 0..50 {
        if TcpStream::connect(("127.0.0.1", gw_port)).await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 1. Precompressed priority br > zstd > gzip + security headers + no Server header
    let r_br = send_http(
        gw_port,
        "GET / HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: gzip, zstd, br\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_br.status, 200);
    assert_eq!(
        r_br.headers.get("content-encoding").map(String::as_str),
        Some("br")
    );
    assert_eq!(
        r_br.headers.get("cache-control").map(String::as_str),
        Some("no-cache")
    );
    assert_eq!(
        r_br.headers.get("x-frame-options").map(String::as_str),
        Some("DENY")
    );
    assert!(r_br
        .headers
        .get("content-security-policy")
        .is_some_and(|v| v.contains("'sha256-45bz6PLH4lg2bQ4R1jojU3+ajHeI4X9B+7tHixF44AM='")));
    assert!(r_br
        .headers
        .get("strict-transport-security")
        .is_some_and(|v| v.contains("includeSubDomains")));
    assert!(!r_br.headers.contains_key("server"));
    assert_eq!(r_br.body, b"BR-INDEX");

    let r_zst = send_http(
        gw_port,
        "GET / HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: gzip, zstd\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(
        r_zst.headers.get("content-encoding").map(String::as_str),
        Some("zstd")
    );
    assert_eq!(r_zst.body, b"ZST-INDEX");

    // ETag 304 support
    let etag = r_br.headers.get("etag").unwrap();
    let r_304 = send_http(
        gw_port,
        &format!(
            "GET / HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: br\r\nIf-None-Match: {etag}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(r_304.status, 304);

    // 2. SPA fallback vs /assets 404 vs /fonts cache
    let r_spa = send_http(
        gw_port,
        "GET /recordings/some-id HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_spa.status, 200);
    assert_eq!(r_spa.body, b"<html>raw-index</html>");

    let r_asset_ok = send_http(
        gw_port,
        "GET /assets/app-123.js HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: br\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_asset_ok.status, 200);
    assert_eq!(
        r_asset_ok.headers.get("cache-control").map(String::as_str),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(r_asset_ok.body, b"BR-ASSET");

    let r_asset_404 = send_http(
        gw_port,
        "GET /assets/does-not-exist.js HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_asset_404.status, 404);

    let r_font = send_http(
        gw_port,
        "GET /fonts/plex.woff2 HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: br\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_font.status, 200);
    assert!(!r_font.headers.contains_key("content-encoding"));
    assert_eq!(
        r_font.headers.get("cache-control").map(String::as_str),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(r_font.body, b"WOFF2BYTES");

    // 3. Untrusted host rejected with 400
    let r_bad_host = send_http(
        gw_port,
        "GET / HTTP/1.1\r\nHost: evil.attacker.test\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_bad_host.status, 400);

    // 4. /media/* HMAC in-process check, local-cache hit + Range 206 (0 upstream hits!)
    let exp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
        + 3600;
    // Non-range prefix grants are manifest-bound; bare p=1 is rejected.
    let psig = sign(
        &format!("prefix:tiktok/alice/sess1:{exp}:manifest:index.m3u8"),
        secret,
    );

    let r_media_denied = send_http(
        gw_port,
        &format!(
            "GET /media/tiktok/alice/sess1/seg_00000.ts?exp={exp}&sig=wrong&p=1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(r_media_denied.status, 403);
    assert_eq!(upstream_hits.load(Ordering::SeqCst), 0);

    // Multibyte UTF-8 path and `m=` query param must return 403 cleanly (never panic)
    let r_utf8_m = send_http(
        gw_port,
        &format!(
            "GET /media/a/b?exp={exp}&sig=00&p=1&r=0-1&m=%C3%A9%C3%A9%C3%A9 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(r_utf8_m.status, 403);
    let r_utf8_path = send_http(
        gw_port,
        &format!(
            "GET /media/a/%C3%A9%C3%A9%C3%A9.m3u8?exp={exp}&sig=00&p=1&r=0-1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(r_utf8_path.status, 403);
    assert_eq!(upstream_hits.load(Ordering::SeqCst), 0);

    let r_media_hit = send_http(
        gw_port,
        &format!(
            "GET /media/tiktok/alice/sess1/seg_00000.ts?exp={exp}&sig={psig}&p=1&m=index.m3u8 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(r_media_hit.status, 200);
    assert_eq!(
        r_media_hit
            .headers
            .get("x-streamkeeper-media-source")
            .map(String::as_str),
        Some("local-cache")
    );
    assert!(
        r_media_hit
            .headers
            .get("cache-control")
            .is_some_and(|v| v.starts_with("private,")),
        "private recordings must never advertise public cache-control"
    );
    assert_eq!(r_media_hit.body, b"0123456789");
    assert_eq!(upstream_hits.load(Ordering::SeqCst), 0);

    let r_media_range = send_http(
        gw_port,
        &format!(
            "GET /media/tiktok/alice/sess1/seg_00000.ts?exp={exp}&sig={psig}&p=1&m=index.m3u8 HTTP/1.1\r\nHost: localhost\r\nRange: bytes=2-5\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(r_media_range.status, 206);
    assert_eq!(
        r_media_range
            .headers
            .get("content-range")
            .map(String::as_str),
        Some("bytes 2-5/10")
    );
    assert_eq!(r_media_range.body, b"2345");
    assert_eq!(upstream_hits.load(Ordering::SeqCst), 0);

    // Cache miss & .m3u8 proxy through to upstream API
    let r_media_miss = send_http(
        gw_port,
        &format!(
            "GET /media/tiktok/alice/sess1/seg_00099.ts?exp={exp}&sig={psig}&p=1&m=index.m3u8 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(r_media_miss.status, 200);
    assert_eq!(
        r_media_miss
            .headers
            .get("x-upstream-progressive")
            .map(String::as_str),
        Some("1"),
        "Pingora must inject x-sk-progressive: 1 on non-Range cold HLS segment cache misses"
    );
    assert!(String::from_utf8_lossy(&r_media_miss.body).starts_with("UPSTREAM:/media/"));
    assert_eq!(upstream_hits.load(Ordering::SeqCst), 1);

    // 5. Edge upload 413 guard (does not reach upstream) + path normalization/traversal guards
    let r_upload_big = send_http(
        gw_port,
        "POST /api/v1/nodes/upload-segment HTTP/1.1\r\nHost: localhost\r\nContent-Length: 999999999\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_upload_big.status, 413);
    let r_upload_double_slash = send_http(
        gw_port,
        "POST /api/v1/nodes//upload-manifest HTTP/1.1\r\nHost: localhost\r\nContent-Length: 99999999\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_upload_double_slash.status, 413);
    let r_traversal = send_http(
        gw_port,
        "GET /api/v1/nodes/../targets HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_traversal.status, 400);
    assert_eq!(upstream_hits.load(Ordering::SeqCst), 1);

    // 6. Edge SSE streaming (first chunk arrives immediately before stream completes)
    let mut sse_stream = TcpStream::connect(("127.0.0.1", gw_port)).await.unwrap();
    sse_stream
        .write_all(b"GET /api/v1/events/stream?uid=1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut first_buf = vec![0u8; 512];
    let n = tokio::time::timeout(Duration::from_millis(200), sse_stream.read(&mut first_buf))
        .await
        .expect("SSE first chunk must arrive unbuffered before 300ms upstream delay")
        .unwrap();
    let first_text = String::from_utf8_lossy(&first_buf[..n]);
    assert!(first_text.contains("200 OK"));
    let mut rest_buf = Vec::new();
    sse_stream.read_to_end(&mut rest_buf).await.unwrap();
    let full_sse = format!("{first_text}{}", String::from_utf8_lossy(&rest_buf));
    assert!(full_sse
        .to_ascii_lowercase()
        .contains("x-accel-buffering: no"));
    assert!(full_sse.contains("{\"ping\":1}"));
    assert!(full_sse.contains("{\"ping\":2}"));

    // 7. Edge rate limit (limit=4 for same bearer token -> 5th request returns 429)
    for _ in 0..4 {
        let ok = send_http(
            gw_port,
            "GET /api/v1/targets HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer sk_test_token\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(ok.status, 200);
    }
    let r_429 = send_http(
        gw_port,
        "GET /api/v1/targets HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer sk_test_token\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_429.status, 429);

    // 8. HEAD, 416 Range Not Satisfiable & Weak ETag 304
    let r_head = send_http(
        gw_port,
        "HEAD /assets/app-123.js HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_head.status, 200);
    assert!(r_head.body.is_empty());

    let r_416 = send_http(
        gw_port,
        &format!(
            "GET /media/tiktok/alice/sess1/seg_00000.ts?exp={exp}&sig={psig}&p=1&m=index.m3u8 HTTP/1.1\r\nHost: localhost\r\nRange: bytes=9999-\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(r_416.status, 416);

    let r_weak_304 = send_http(
        gw_port,
        &format!(
            "GET / HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: br\r\nIf-None-Match: W/{etag}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(r_weak_304.status, 304);

    // 9. Range requests and manifests must NOT forward x-sk-progressive: 1 (even if client sends it)
    let r_media_miss_range = send_http(
        gw_port,
        &format!(
            "GET /media/tiktok/alice/sess1/seg_00099.ts?exp={exp}&sig={psig}&p=1&m=index.m3u8 HTTP/1.1\r\nHost: localhost\r\nRange: bytes=0-63\r\nx-sk-progressive: 1\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(r_media_miss_range.status, 200);
    assert_eq!(
        r_media_miss_range
            .headers
            .get("x-upstream-progressive")
            .map(String::as_str),
        Some("")
    );

    let r_media_miss_m4s = send_http(
        gw_port,
        &format!(
            "GET /media/tiktok/alice/sess1/seg_00099.m4s?exp={exp}&sig={psig}&p=1&m=index.m3u8 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(r_media_miss_m4s.status, 200);
    assert_eq!(
        r_media_miss_m4s
            .headers
            .get("x-upstream-progressive")
            .map(String::as_str),
        Some("1")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_untrusted_cf_connecting_ip_stripped_and_bounded_retry() {
    let dir = TempDir::new().unwrap();
    let srv_root = dir.path().join("srv");
    std::fs::create_dir_all(&srv_root).unwrap();
    std::fs::write(srv_root.join("index.html"), b"<html>ok</html>").unwrap();

    // Mock upstream echoes x-forwarded-for and cf-connecting-ip headers it received
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut reader = BufReader::new(&mut sock);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                    return;
                }
                let mut cf = String::new();
                let mut xff = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        if k.eq_ignore_ascii_case("cf-connecting-ip") {
                            cf = v.trim().to_string();
                        } else if k.eq_ignore_ascii_case("x-forwarded-for") {
                            xff = v.trim().to_string();
                        }
                    }
                }
                let body = format!("{{\"cf\":\"{cf}\",\"xff\":\"{xff}\"}}");
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let gw_port = free_port();
    let config = GatewayConfig {
        env: "test".to_string(),
        listen_addr: format!("127.0.0.1:{gw_port}"),
        api_upstream: format!("127.0.0.1:{upstream_port}"),
        static_root: srv_root.clone(),
        media_cache_root: dir.path().join("media"),
        secret_key: "integration-secret-key".to_string(),
        edge_node_auth_secret: String::new(),
        trusted_hosts: vec!["localhost".to_string(), "127.0.0.1".to_string()],
        trust_proxy_headers: false,
        rate_limit_per_min: 100,
        sse_max_inflight_per_ip: 10,
        threads: 1,
    };

    // Note: peer is 127.0.0.1 (trusted private peer), so let's also verify a closed upstream
    // port doesn't hang or panic (retry bounded to 1).
    let dead_port = free_port();
    let gw_dead_port = free_port();
    let mut dead_cfg = config.clone();
    dead_cfg.listen_addr = format!("127.0.0.1:{gw_dead_port}");
    dead_cfg.api_upstream = format!("127.0.0.1:{dead_port}");

    std::thread::spawn(move || {
        let mut server = Server::new_with_opt_and_conf(None, ServerConf::default());
        server.bootstrap();
        let listen = config.listen_addr.clone();
        let mut svc = http_proxy_service(&server.configuration, StreamKeeperGateway::new(config));
        svc.add_tcp(&listen);
        server.add_service(svc);
        server.run_forever();
    });
    std::thread::spawn(move || {
        let mut server = Server::new_with_opt_and_conf(None, ServerConf::default());
        server.bootstrap();
        let listen = dead_cfg.listen_addr.clone();
        let mut svc = http_proxy_service(&server.configuration, StreamKeeperGateway::new(dead_cfg));
        svc.add_tcp(&listen);
        server.add_service(svc);
        server.run_forever();
    });

    for p in [gw_port, gw_dead_port] {
        for _ in 0..50 {
            if TcpStream::connect(("127.0.0.1", p)).await.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    // Dead upstream returns 502 quickly with bounded retry
    let r_dead = send_http(
        gw_dead_port,
        "GET /api/v1/targets HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_dead.status, 502);

    // Untrusted/private peer forwarding sanity: authoritative X-Forwarded-For set, cf-connecting-ip stripped
    let r_fwd = send_http(
        gw_port,
        "GET /api/v1/targets HTTP/1.1\r\nHost: localhost\r\nCF-Connecting-IP: 203.0.113.5\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_fwd.status, 200);
    let body_str = String::from_utf8_lossy(&r_fwd.body);
    assert_eq!(body_str, r#"{"cf":"","xff":"203.0.113.5"}"#);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_api_only_mode_without_static_frontend() {
    let dir = TempDir::new().unwrap();
    let srv_root = dir.path().join("srv");
    std::fs::create_dir_all(&srv_root).unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut reader = BufReader::new(&mut sock);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                    return;
                }
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                }
                let body = r#"{"status":"ok"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let gw_port = free_port();
    let config = GatewayConfig {
        env: "test".to_string(),
        listen_addr: format!("127.0.0.1:{gw_port}"),
        api_upstream: format!("127.0.0.1:{upstream_port}"),
        static_root: srv_root,
        media_cache_root: dir.path().join("media"),
        secret_key: "integration-secret-key".to_string(),
        edge_node_auth_secret: String::new(),
        trusted_hosts: vec!["localhost".to_string(), "127.0.0.1".to_string()],
        trust_proxy_headers: false,
        rate_limit_per_min: 100,
        sse_max_inflight_per_ip: 10,
        threads: 1,
    };

    std::thread::spawn(move || {
        let mut server = Server::new_with_opt_and_conf(None, ServerConf::default());
        server.bootstrap();
        let listen = config.listen_addr.clone();
        let mut svc = http_proxy_service(&server.configuration, StreamKeeperGateway::new(config));
        svc.add_tcp(&listen);
        server.add_service(svc);
        server.run_forever();
    });

    for _ in 0..50 {
        if TcpStream::connect(("127.0.0.1", gw_port)).await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let r_root = send_http(
        gw_port,
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_root.status, 200);
    assert_eq!(
        r_root.headers.get("content-type").map(String::as_str),
        Some("application/json")
    );
    assert_eq!(
        r_root
            .headers
            .get("x-content-type-options")
            .map(String::as_str),
        Some("nosniff")
    );
    assert!(String::from_utf8_lossy(&r_root.body).contains("api-only"));

    let r_head = send_http(
        gw_port,
        "HEAD / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_head.status, 200);
    assert!(r_head.body.is_empty());

    let r_spa = send_http(
        gw_port,
        "GET /targets HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_spa.status, 404);
    assert!(String::from_utf8_lossy(&r_spa.body).contains("Not found"));

    let r_asset = send_http(
        gw_port,
        "GET /assets/app.js HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_asset.status, 404);
    assert!(String::from_utf8_lossy(&r_asset.body).contains("Not found"));

    let r_api = send_http(
        gw_port,
        "GET /api/healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(r_api.status, 200);
    assert!(String::from_utf8_lossy(&r_api.body).contains("ok"));
}
