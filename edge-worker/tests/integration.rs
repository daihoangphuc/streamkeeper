//! Async integration & security invariant tests for `streamkeeper-edge-worker`.
//!
//! Spins up real local HTTP/1.1 Axum mock servers (Master Control Plane,
//! Cloudflare Worker Resolver, TikTok Webcast/Web) with zero external network calls.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::{Form, Multipart, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use streamkeeper_transmuxer::sps::StreamMetadata;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use streamkeeper_edge_worker::api_types::{ClaimedSession, ExportJobInfo};
use streamkeeper_edge_worker::config::{EdgeConfig, AGENT_VERSION};
use streamkeeper_edge_worker::error::EdgeError;
use streamkeeper_edge_worker::exporter::run_export_job;
use streamkeeper_edge_worker::master_client::MasterClient;
use streamkeeper_edge_worker::node::EdgeWorkerNode;
use streamkeeper_edge_worker::recorder::{run_recording_job, RecordingContext};
use streamkeeper_edge_worker::retained::{
    post_segment, save_retained_state, sweep_retained_once, FloodGate, UploadOutcome,
};
use streamkeeper_edge_worker::tiktok_resolver::{
    build_public_client, resolve_candidates_via_worker_url, resolve_tiktok_direct_with_bases,
};

async fn spawn_router(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().expect("local_addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

fn make_test_config(master_url: String, scratch_dir: std::path::PathBuf) -> EdgeConfig {
    EdgeConfig {
        master_api_url: master_url,
        worker_auth_token: "initial-node-secret".to_owned(),
        node_name: "edge-test-sg-01".to_owned(),
        node_region: "sg".to_owned(),
        max_concurrent_slots: 4,
        scratch_dir,
        heartbeat_interval: Duration::from_millis(80),
        claim_poll_interval: Duration::from_millis(60),
        has_local_claim_poll_interval: false,
        hls_segment_seconds: 10,
        hls_container: "ts".to_owned(),
        has_local_hls_container: false,
        recorder_engine: "auto".to_owned(),
        resolver_url: String::new(),
        resolver_key: String::new(),
        has_local_resolver_url: false,
        enable_distributed_export: false,
        sweeper_interval: Duration::from_secs(60),
    }
}

/// Build valid 188-byte aligned MPEG-TS payload (0x47 sync byte every 188 bytes).
fn fake_mpegts_bytes(packets: usize) -> Vec<u8> {
    let mut buf = vec![0u8; packets * 188];
    for i in 0..packets {
        buf[i * 188] = 0x47;
    }
    buf
}

#[derive(Default)]
struct MasterMockState {
    register_calls: AtomicUsize,
    heartbeat_calls: AtomicUsize,
    claim_calls: AtomicUsize,
    last_register_auth: Mutex<Option<String>>,
    last_register_version: Mutex<Option<String>>,
    last_heartbeat_auth: Mutex<Option<String>>,
    flood_active: AtomicBool,
    uploaded_segments: Mutex<Vec<(String, String, String, usize)>>,
    uploaded_manifests: Mutex<Vec<(String, String)>>,
    finish_payloads: Mutex<Vec<Value>>,
}

async fn handle_register(
    State(st): State<Arc<MasterMockState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    st.register_calls.fetch_add(1, Ordering::SeqCst);
    let auth = headers
        .get("x-node-auth")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    *st.last_register_auth.lock().expect("lock") = auth;
    *st.last_register_version.lock().expect("lock") = body
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_owned);

    (
        StatusCode::OK,
        Json(json!({
            "status": "ok",
            "node_id": Uuid::new_v4().to_string(),
            "node_name": body.get("node_name"),
            "region": "sg",
            "heartbeat_interval_seconds": 10,
            "worker_token": "rotated-token-456",
            "resolver_url": "https://resolver-from-master.example",
            "hls_container": "fmp4",
            "claim_poll_interval_seconds": 15.0
        })),
    )
}

async fn handle_heartbeat(
    State(st): State<Arc<MasterMockState>>,
    headers: HeaderMap,
    Json(_body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    st.heartbeat_calls.fetch_add(1, Ordering::SeqCst);
    let auth = headers
        .get("x-node-auth")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    *st.last_heartbeat_auth.lock().expect("lock") = auth;

    (
        StatusCode::OK,
        Json(json!({
            "status": "ok",
            "ack_at": "2026-12-06T00:00:00Z",
            "max_slots": 12,
            "node_status": "online",
            "resolver_url": "https://resolver-updated.example",
            "hls_container": "ts",
            "claim_poll_interval_seconds": 18.0
        })),
    )
}

async fn handle_claim_job(
    State(st): State<Arc<MasterMockState>>,
    Json(_body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    st.claim_calls.fetch_add(1, Ordering::SeqCst);
    (StatusCode::OK, Json(json!({ "has_job": false })))
}

async fn handle_upload_segment(
    State(st): State<Arc<MasterMockState>>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> (StatusCode, Json<Value>) {
    if headers.get("x-node-auth").is_none() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "detail": "missing auth" })),
        );
    }
    let mut session_id = String::new();
    let mut filename = String::new();
    let mut content_type = String::new();
    let mut byte_len = 0usize;

    // Drain multipart body first (mirrors real FastAPI `upload_segment`, which reads
    // the uploaded file before calling Telegram and returning 429 FloodWait).
    while let Some(field) = multipart.next_field().await.expect("multipart field") {
        match field.name() {
            Some("session_id") => {
                session_id = field.text().await.expect("session_id text");
            }
            Some("filename") => {
                filename = field.text().await.expect("filename text");
            }
            Some("file") => {
                content_type = field.content_type().unwrap_or("").to_owned();
                let data = field.bytes().await.expect("file bytes");
                byte_len = data.len();
            }
            _ => {}
        }
    }

    if st.flood_active.load(Ordering::SeqCst) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({
                "detail": { "status": "flood_wait", "retry_after": 120 }
            })),
        );
    }

    st.uploaded_segments.lock().expect("lock").push((
        session_id.clone(),
        filename.clone(),
        content_type,
        byte_len,
    ));

    (
        StatusCode::OK,
        Json(
            json!({ "status": "ok", "key": format!("{session_id}/{filename}"), "size_bytes": byte_len }),
        ),
    )
}

async fn handle_upload_manifest(
    State(st): State<Arc<MasterMockState>>,
    Form(form): Form<HashMap<String, String>>,
) -> (StatusCode, Json<Value>) {
    let sid = form.get("session_id").cloned().unwrap_or_default();
    let content = form.get("manifest_content").cloned().unwrap_or_default();
    st.uploaded_manifests
        .lock()
        .expect("lock")
        .push((sid.clone(), content));
    (
        StatusCode::OK,
        Json(json!({ "status": "ok", "key": format!("{sid}/index.m3u8") })),
    )
}

async fn handle_finish_job(
    State(st): State<Arc<MasterMockState>>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    st.finish_payloads.lock().expect("lock").push(body);
    (
        StatusCode::OK,
        Json(json!({ "status": "ok", "final_status": "finished" })),
    )
}

fn master_router(state: Arc<MasterMockState>) -> Router {
    Router::new()
        .route("/api/v1/nodes/register", post(handle_register))
        .route("/api/v1/nodes/heartbeat", post(handle_heartbeat))
        .route("/api/v1/nodes/claim-job", post(handle_claim_job))
        .route("/api/v1/nodes/upload-segment", post(handle_upload_segment))
        .route(
            "/api/v1/nodes/upload-manifest",
            post(handle_upload_manifest),
        )
        .route("/api/v1/nodes/finish-job", post(handle_finish_job))
        .with_state(state)
}

#[tokio::test]
async fn test_register_and_heartbeat_dynamic_sync_and_token_rotation() {
    let state = Arc::new(MasterMockState::default());
    let base_url = spawn_router(master_router(Arc::clone(&state))).await;
    let tmp = tempfile::tempdir().expect("tempdir");

    let cfg = make_test_config(base_url.clone(), tmp.path().to_path_buf());
    let node = EdgeWorkerNode::new(cfg).expect("init node");

    assert!(node.register().await);
    assert_eq!(
        state.last_register_auth.lock().expect("lock").as_deref(),
        Some("initial-node-secret")
    );
    assert_eq!(
        state.last_register_version.lock().expect("lock").as_deref(),
        Some(AGENT_VERSION)
    );
    // Synced resolver_url, hls_container, claim_poll_interval, and rotated worker_token from /register
    assert_eq!(
        node.current_resolver_url(),
        "https://resolver-from-master.example"
    );
    assert_eq!(node.current_hls_container(), "fmp4");
    assert_eq!(node.current_claim_poll_interval(), Duration::from_secs(15));

    assert!(node.send_heartbeat_once(false).await);
    // Heartbeat must use the rotated token!
    assert_eq!(
        state.last_heartbeat_auth.lock().expect("lock").as_deref(),
        Some("rotated-token-456")
    );
    // Dynamic sync of max_slots, resolver_url, hls_container, and claim_poll_interval from /heartbeat
    assert_eq!(node.current_max_slots(), 12);
    assert_eq!(
        node.current_resolver_url(),
        "https://resolver-updated.example"
    );
    assert_eq!(node.current_hls_container(), "ts");
    assert_eq!(node.current_claim_poll_interval(), Duration::from_secs(18));

    // Local TIKTOK_WORKER_RESOLVER_URL, HLS_CONTAINER, and CLAIM_POLL_INTERVAL overrides MUST NOT be overwritten
    let mut local_cfg = make_test_config(base_url, tmp.path().join("local-override"));
    local_cfg.resolver_url = "https://my-local-resolver.example".to_owned();
    local_cfg.has_local_resolver_url = true;
    local_cfg.hls_container = "ts".to_owned();
    local_cfg.has_local_hls_container = true;
    local_cfg.claim_poll_interval = Duration::from_secs(12);
    local_cfg.has_local_claim_poll_interval = true;
    let local_node = EdgeWorkerNode::new(local_cfg).expect("init local node");
    assert!(local_node.register().await);
    assert_eq!(local_node.current_hls_container(), "ts");
    assert_eq!(
        local_node.current_claim_poll_interval(),
        Duration::from_secs(12)
    );
    assert!(local_node.send_heartbeat_once(false).await);
    assert_eq!(
        local_node.current_resolver_url(),
        "https://my-local-resolver.example"
    );
    assert_eq!(local_node.current_hls_container(), "ts");
    assert_eq!(
        local_node.current_claim_poll_interval(),
        Duration::from_secs(12)
    );
}

#[tokio::test]
async fn test_worker_resolver_failover_auth_and_no_master_token_leak() {
    type SeenHeaderRow = (Option<String>, Option<String>, Option<String>);
    let seen_headers: Arc<Mutex<Vec<SeenHeaderRow>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_query: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));

    // Server A always fails with 500
    let app_a = Router::new().route("/", get(|| async { StatusCode::INTERNAL_SERVER_ERROR }));
    let url_a = spawn_router(app_a).await;

    // Server B succeeds and captures headers & query params
    let sh = Arc::clone(&seen_headers);
    let sq = Arc::clone(&seen_query);
    let app_b = Router::new().route(
        "/",
        get(move |headers: HeaderMap, Query(params): Query<HashMap<String, String>>| {
            let sh = Arc::clone(&sh);
            let sq = Arc::clone(&sq);
            async move {
                let x_node_auth = headers
                    .get("x-node-auth")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                let authorization = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                let resolver_key = headers
                    .get("x-resolver-key")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                sh.lock()
                    .expect("lock")
                    .push((x_node_auth, authorization, resolver_key));
                *sq.lock().expect("lock") = params;

                Json(json!({
                    "is_live": true,
                    "room_id": "7411112222333344",
                    "stream_urls": [
                        { "url": "https://pull.cdn.example/live.flv", "protocol": "flv", "quality": "source" },
                        { "url": "https://pull.cdn.example/live.m3u8", "protocol": "hls", "quality": "source" }
                    ]
                }))
            }
        }),
    );
    let url_b = spawn_router(app_b).await;

    let combined = format!("{url_a}, {url_b}");
    let public_client = build_public_client().expect("public client");
    let (cands, room_id, is_live) = resolve_candidates_via_worker_url(
        &public_client,
        &combined,
        "@alice",
        Some("7400000000000000"),
        "my-resolver-secret",
        true,
    )
    .await;

    assert_eq!(cands.len(), 2);
    assert_eq!(cands[0].protocol, "flv");
    assert_eq!(cands[1].protocol, "hls");
    assert_eq!(room_id.as_deref(), Some("7411112222333344"));
    assert_eq!(is_live, Some(true));

    let captured_headers = seen_headers.lock().expect("lock");
    assert_eq!(captured_headers.len(), 1);
    assert_eq!(
        captured_headers[0].0, None,
        "x-node-auth MUST NEVER leak to resolver"
    );
    assert_eq!(
        captured_headers[0].1, None,
        "authorization MUST NEVER leak to resolver"
    );
    assert_eq!(
        captured_headers[0].2.as_deref(),
        Some("my-resolver-secret"),
        "X-Resolver-Key must be forwarded"
    );

    let q = seen_query.lock().expect("lock");
    assert_eq!(q.get("username").map(String::as_str), Some("alice"));
    assert_eq!(
        q.get("room_id").map(String::as_str),
        Some("7400000000000000")
    );
    assert_eq!(q.get("nocache").map(String::as_str), Some("1"));
}

#[tokio::test]
async fn test_direct_tiktok_resolver_and_bounded_html_dos_protection() {
    let leaked_auth = Arc::new(AtomicBool::new(false));
    let leaked_flag = Arc::clone(&leaked_auth);

    let app = Router::new()
        .route(
            "/webcast/room/info/",
            get(move |headers: HeaderMap, Query(q): Query<HashMap<String, String>>| {
                let lf = Arc::clone(&leaked_flag);
                async move {
                    if headers.get("x-node-auth").is_some() {
                        lf.store(true, Ordering::SeqCst);
                    }
                    if q.get("room_id").map(String::as_str) == Some("7455556666777788") {
                        Json(json!({
                            "data": {
                                "stream_url": {
                                    "flv_pull_url": {
                                        "FULL_HD1": "https://pull.tiktok.test/source.flv"
                                    },
                                    "hls_pull_url": "https://pull.tiktok.test/source.m3u8"
                                }
                            }
                        }))
                    } else {
                        Json(json!({ "data": {} }))
                    }
                }
            }),
        )
        .route(
            "/api-live/user/room/",
            get(|| async { Json(json!({ "data": {} })) }),
        )
        .route(
            "/@streamer_bob/live",
            get(|| async {
                // Simulate a bloated 1.5 MiB HTML page to verify bounded 512 KiB reader
                let prefix = r#"<html><head></head><body><script>{"liveRoom":{"streamUrl":{"flv_pull_url":{"FULL_HD1":"https://pull.tiktok.test/from_html.flv"}}}}</script>"#;
                let padding = "x".repeat(1_500_000);
                format!("{prefix}{padding}</body></html>")
            }),
        );

    let base = spawn_router(app).await;
    let public_client = build_public_client().expect("public client");

    // Step 1: known room_id hits /webcast/room/info/ directly
    let (cands1, rid1) = resolve_tiktok_direct_with_bases(
        &public_client,
        "streamer_bob",
        Some("7455556666777788"),
        &base,
        &base,
    )
    .await;
    assert_eq!(rid1.as_deref(), Some("7455556666777788"));
    assert_eq!(cands1.len(), 2);
    assert_eq!(cands1[0].url, "https://pull.tiktok.test/source.flv");

    // Step 3: unknown room_id falls back to HTML scrape with bounded 512 KiB read
    let (cands3, _) =
        resolve_tiktok_direct_with_bases(&public_client, "@streamer_bob", None, &base, &base).await;
    assert_eq!(cands3.len(), 1);
    assert_eq!(cands3[0].url, "https://pull.tiktok.test/from_html.flv");
    assert!(!leaked_auth.load(Ordering::SeqCst));
}

#[tokio::test]
async fn test_streaming_upload_floodwait_retention_and_sweeper_recovery() {
    let state = Arc::new(MasterMockState::default());
    let base_url = spawn_router(master_router(Arc::clone(&state))).await;

    let tmp = tempfile::tempdir().expect("tempdir");
    let sid = Uuid::new_v4().to_string();
    let sdir = tmp.path().join(&sid);
    tokio::fs::create_dir_all(&sdir).await.expect("mkdir");

    let seg0_path = sdir.join("seg_00000.ts");
    let seg1_path = sdir.join("seg_00001.ts");
    let m3u8_path = sdir.join("index.m3u8");
    let ts_payload = fake_mpegts_bytes(16); // 3008 bytes, 188-byte aligned

    tokio::fs::write(&seg0_path, &ts_payload)
        .await
        .expect("write seg0");
    tokio::fs::write(&seg1_path, &ts_payload)
        .await
        .expect("write seg1");
    tokio::fs::write(
        &m3u8_path,
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\nseg_00000.ts\n#EXTINF:10.0,\nseg_00001.ts\n",
    )
    .await
    .expect("write m3u8");

    let client =
        MasterClient::new(base_url, "edge-test-01", "tok-valid".to_owned()).expect("master client");

    // seg_00000 succeeds
    assert_eq!(
        post_segment(&client, &sid, &seg0_path, "seg_00000.ts").await,
        UploadOutcome::Ok
    );
    tokio::fs::remove_file(&seg0_path)
        .await
        .expect("unlink seg0");

    // Master triggers Telegram FloodWait 429 for seg_00001
    state.flood_active.store(true, Ordering::SeqCst);
    assert_eq!(
        post_segment(&client, &sid, &seg1_path, "seg_00001.ts").await,
        UploadOutcome::Flood(120.0)
    );

    // Persist retained.json atomically
    let mut uploaded = BTreeMap::new();
    uploaded.insert("seg_00000.ts".to_owned(), ts_payload.len() as u64);
    let media_meta = StreamMetadata {
        resolution: Some("1080x1920".to_owned()),
        video_codec: Some("h264".to_owned()),
        audio_codec: Some("aac".to_owned()),
    };
    save_retained_state(
        &sdir,
        &sid,
        "edge-test-01",
        &uploaded,
        20,
        Some(&format!("{sid}/thumb.jpg")),
        Some(&media_meta),
        "telegram flood wait",
        false,
        None,
    )
    .await
    .expect("save retained");

    // While FloodGate is active, sweeper MUST NOT attempt flush
    let paused_gate = FloodGate::new();
    paused_gate.record_flood(120.0);
    sweep_retained_once(&client, "edge-test-01", tmp.path(), &paused_gate).await;
    assert!(sdir.exists(), "retained dir must stay while flood paused");

    // Once FloodWait lifts, sweeper flushes seg_00001 + index.m3u8 + finish-job and removes dir
    state.flood_active.store(false, Ordering::SeqCst);
    let open_gate = FloodGate::new();
    sweep_retained_once(&client, "edge-test-01", tmp.path(), &open_gate).await;

    assert!(
        !sdir.exists(),
        "retained dir must be cleaned up after flush"
    );

    let segs = state.uploaded_segments.lock().expect("lock");
    assert_eq!(segs.len(), 2);
    assert_eq!(segs[0].1, "seg_00000.ts");
    assert_eq!(segs[0].2, "video/mp2t");
    assert_eq!(segs[0].3, ts_payload.len());
    assert_eq!(segs[1].1, "seg_00001.ts");
    assert_eq!(segs[1].2, "video/mp2t");

    let manifests = state.uploaded_manifests.lock().expect("lock");
    assert_eq!(manifests.len(), 1);
    assert_eq!(manifests[0].0, sid);
    assert!(manifests[0].1.contains("seg_00001.ts"));

    let finishes = state.finish_payloads.lock().expect("lock");
    assert_eq!(finishes.len(), 1);
    assert_eq!(finishes[0]["status"], "finished");
    assert_eq!(finishes[0]["segment_count"], 2);
    assert_eq!(
        finishes[0]["file_size_bytes"],
        (ts_payload.len() * 2) as u64
    );
    assert_eq!(finishes[0]["storage_key"], format!("{sid}/index.m3u8"));
    assert_eq!(finishes[0]["resolution"], "1080x1920");
    assert_eq!(finishes[0]["video_codec"], "h264");
    assert_eq!(finishes[0]["audio_codec"], "aac");
}

#[tokio::test]
async fn test_retained_sweeper_reclaims_expired_dirs_over_24h() {
    let state = Arc::new(MasterMockState::default());
    let base_url = spawn_router(master_router(Arc::clone(&state))).await;
    let client = MasterClient::new(base_url, "edge-test-01", "tok".to_owned()).expect("client");

    let tmp = tempfile::tempdir().expect("tempdir");
    let sid = Uuid::new_v4().to_string();
    let sdir = tmp.path().join(&sid);
    tokio::fs::create_dir_all(&sdir).await.expect("mkdir");

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("epoch")
        .as_secs_f64();
    let expired_ts = now - (25.0 * 3600.0);

    save_retained_state(
        &sdir,
        &sid,
        "edge-test-01",
        &BTreeMap::new(),
        10,
        None,
        None,
        "telegram flood wait",
        false,
        Some(expired_ts),
    )
    .await
    .expect("save expired");

    let gate = FloodGate::new();
    sweep_retained_once(&client, "edge-test-01", tmp.path(), &gate).await;
    assert!(
        !sdir.exists(),
        "expired >24h retained dir must be reclaimed"
    );
    assert!(state.uploaded_segments.lock().expect("lock").is_empty());
}

#[tokio::test]
async fn test_security_path_traversal_rejected_in_recorder_and_exporter() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let client = MasterClient::new(
        "http://127.0.0.1:9".to_owned(),
        "edge-sec",
        "tok".to_owned(),
    )
    .expect("client");
    let public_client = build_public_client().expect("public client");
    let flood_gate = FloodGate::new();

    let ctx = RecordingContext {
        client: &client,
        public_client: &public_client,
        flood_gate: &flood_gate,
        node_name: "edge-sec",
        scratch_dir: tmp.path(),
        hls_segment_seconds: 10,
        hls_container: "ts",
        recorder_engine: "auto",
        resolver_url: "",
        resolver_key: "",
    };

    let bad_session = ClaimedSession {
        id: "../../etc/passwd".to_owned(),
        ..Default::default()
    };
    let rec_err = run_recording_job(&ctx, bad_session, CancellationToken::new())
        .await
        .expect_err("must reject traversal session_id");
    assert!(matches!(rec_err, EdgeError::InvalidIdentifier { .. }));

    let bad_export = ExportJobInfo {
        job_id: "../escape".to_owned(),
        playlist_url: "/media/abc/index.m3u8".to_owned(),
        ..Default::default()
    };
    let exp_err = run_export_job(&client, tmp.path(), bad_export, CancellationToken::new())
        .await
        .expect_err("must reject traversal job_id");
    assert!(matches!(exp_err, EdgeError::InvalidIdentifier { .. }));
}

#[tokio::test]
async fn test_daemon_register_heartbeat_claim_and_graceful_shutdown() {
    let state = Arc::new(MasterMockState::default());
    let base_url = spawn_router(master_router(Arc::clone(&state))).await;
    let tmp = tempfile::tempdir().expect("tempdir");

    let cfg = make_test_config(base_url, tmp.path().to_path_buf());
    let node = EdgeWorkerNode::new(cfg).expect("init node");
    let shutdown = CancellationToken::new();

    let shutdown_clone = shutdown.clone();
    let handle = tokio::spawn(async move {
        node.run(shutdown_clone).await;
    });

    // Wait deterministically until register + heartbeat + claim-job have all fired
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline {
        if state.register_calls.load(Ordering::SeqCst) >= 1
            && state.heartbeat_calls.load(Ordering::SeqCst) >= 1
            && state.claim_calls.load(Ordering::SeqCst) >= 1
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    shutdown.cancel();

    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("daemon must exit promptly on shutdown")
        .expect("daemon task panicked");

    assert_eq!(state.register_calls.load(Ordering::SeqCst), 1);
    assert!(state.heartbeat_calls.load(Ordering::SeqCst) >= 1);
    assert!(state.claim_calls.load(Ordering::SeqCst) >= 1);
}

#[tokio::test]
async fn test_retained_sweeper_reclaims_on_terminal_409_and_caps_transient_502() {
    use std::sync::atomic::AtomicUsize;

    // 1. Master returns 409 Session is not active -> sweeper must abort on 1st segment and reclaim dir.
    let hits_409 = Arc::new(AtomicUsize::new(0));
    let h409 = Arc::clone(&hits_409);
    let app_409 = Router::new().route(
        "/api/v1/nodes/upload-segment",
        post(move |_body: axum::body::Bytes| {
            let h409 = Arc::clone(&h409);
            async move {
                h409.fetch_add(1, Ordering::SeqCst);
                (
                    StatusCode::CONFLICT,
                    Json(json!({ "detail": "Session is not active" })),
                )
            }
        }),
    );
    let url_409 = spawn_router(app_409).await;
    let tmp_409 = tempfile::tempdir().expect("tempdir");
    let sid_409 = Uuid::new_v4().to_string();
    let sdir_409 = tmp_409.path().join(&sid_409);
    tokio::fs::create_dir_all(&sdir_409).await.expect("mkdir");
    let payload = fake_mpegts_bytes(4);
    for i in 0..5 {
        tokio::fs::write(sdir_409.join(format!("seg_{i:05}.ts")), &payload)
            .await
            .expect("write seg");
    }
    save_retained_state(
        &sdir_409,
        &sid_409,
        "edge-409",
        &BTreeMap::new(),
        50,
        None,
        None,
        "retained before close",
        false,
        None,
    )
    .await
    .expect("save marker");

    let client_409 =
        MasterClient::new(url_409, "edge-409", "tok-valid".to_owned()).expect("client");
    let gate = FloodGate::new();
    sweep_retained_once(&client_409, "edge-409", tmp_409.path(), &gate).await;
    assert_eq!(
        hits_409.load(Ordering::SeqCst),
        1,
        "must stop on first 409 instead of looping all segments"
    );
    assert!(
        !sdir_409.exists(),
        "dead 409 retained dir must be reclaimed immediately"
    );

    // 2. Master returns transient 502 -> sweeper must cap at 3 consecutive failures and KEEP dir.
    let hits_502 = Arc::new(AtomicUsize::new(0));
    let h502 = Arc::clone(&hits_502);
    let app_502 = Router::new().route(
        "/api/v1/nodes/upload-segment",
        post(move |_body: axum::body::Bytes| {
            let h502 = Arc::clone(&h502);
            async move {
                h502.fetch_add(1, Ordering::SeqCst);
                (
                    StatusCode::BAD_GATEWAY,
                    Json(json!({ "detail": "Telegram upstream 502" })),
                )
            }
        }),
    );
    let url_502 = spawn_router(app_502).await;
    let tmp_502 = tempfile::tempdir().expect("tempdir");
    let sid_502 = Uuid::new_v4().to_string();
    let sdir_502 = tmp_502.path().join(&sid_502);
    tokio::fs::create_dir_all(&sdir_502).await.expect("mkdir");
    for i in 0..6 {
        tokio::fs::write(sdir_502.join(format!("seg_{i:05}.ts")), &payload)
            .await
            .expect("write seg");
    }
    save_retained_state(
        &sdir_502,
        &sid_502,
        "edge-502",
        &BTreeMap::new(),
        60,
        None,
        None,
        "transient upstream error",
        false,
        None,
    )
    .await
    .expect("save marker");

    let client_502 =
        MasterClient::new(url_502, "edge-502", "tok-valid".to_owned()).expect("client");
    sweep_retained_once(&client_502, "edge-502", tmp_502.path(), &gate).await;
    assert_eq!(
        hits_502.load(Ordering::SeqCst),
        3,
        "must stop after 3 consecutive transient failures"
    );
    assert!(
        sdir_502.exists(),
        "transient 502 retained dir must be kept for next sweep"
    );
}

#[tokio::test]
async fn test_fmp4_retained_sweeper_uploads_init_mp4_before_m4s_segments() {
    let state = Arc::new(MasterMockState::default());
    let base_url = spawn_router(master_router(Arc::clone(&state))).await;
    let client =
        MasterClient::new(base_url, "edge-fmp4-01", "tok-fmp4".to_owned()).expect("client");

    let tmp = tempfile::tempdir().expect("tempdir");
    let sid = Uuid::new_v4().to_string();
    let sdir = tmp.path().join(&sid);
    tokio::fs::create_dir_all(&sdir).await.expect("mkdir");

    let init_bytes = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso6cmfc";
    let m4s_bytes = b"\x00\x00\x00\x14stypmsdh\x00\x00\x00\x00msdhmsix";
    tokio::fs::write(sdir.join("init.mp4"), init_bytes)
        .await
        .expect("write init");
    tokio::fs::write(sdir.join("seg_00000.m4s"), m4s_bytes)
        .await
        .expect("write seg0");
    tokio::fs::write(
        sdir.join("index.m3u8"),
        "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:10\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:10.0,\nseg_00000.m4s\n",
    )
    .await
    .expect("write m3u8");

    let meta = StreamMetadata {
        resolution: Some("1080x1920".to_owned()),
        video_codec: Some("hevc".to_owned()),
        audio_codec: Some("aac".to_owned()),
    };
    save_retained_state(
        &sdir,
        &sid,
        "edge-fmp4-01",
        &BTreeMap::new(),
        10,
        None,
        Some(&meta),
        "telegram flood wait",
        false,
        None,
    )
    .await
    .expect("save retained");

    let open_gate = FloodGate::new();
    sweep_retained_once(&client, "edge-fmp4-01", tmp.path(), &open_gate).await;
    assert!(
        !sdir.exists(),
        "fmp4 retained dir must be reclaimed after flush"
    );

    let segs = state.uploaded_segments.lock().expect("lock");
    assert_eq!(segs.len(), 2);
    assert_eq!(segs[0].1, "init.mp4");
    assert_eq!(segs[0].2, "video/mp4");
    assert_eq!(segs[1].1, "seg_00000.m4s");
    assert_eq!(segs[1].2, "video/iso.segment");

    let finishes = state.finish_payloads.lock().expect("lock");
    assert_eq!(finishes.len(), 1);
    assert_eq!(finishes[0]["segment_count"], 1);
    assert_eq!(
        finishes[0]["file_size_bytes"],
        (init_bytes.len() + m4s_bytes.len()) as u64
    );
    assert_eq!(finishes[0]["video_codec"], "hevc");
}
