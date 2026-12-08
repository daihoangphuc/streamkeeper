//! Multiplexed multi-stream daemon over Unix Domain Socket (Linux) or loopback TCP (Windows).
//!
//! Protocol: newline-delimited JSON (NDJSON) request -> NDJSON response per connection.
//! A single persistent daemon shares 1 Tokio runtime, 1 `rustls` root cert store, and 1
//! pooled HTTP client across 30–50+ concurrent recording streams (~8–14 MiB base + ~2 MiB/stream).

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{watch, Mutex};

use crate::error::{Result, TransmuxError, EXIT_CODE_UNSUPPORTED};
use crate::fmp4::ContainerFormat;
use crate::http_client::HttpClientPool;
use crate::pipeline::{run_probe, run_record, InputProtocol, RecordRequest};

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum RpcRequest {
    Health,
    Probe {
        url: String,
        #[serde(default)]
        protocol: Option<String>,
        #[serde(default)]
        headers: HashMap<String, String>,
        #[serde(default)]
        proxy: Option<String>,
        #[serde(default = "default_probe_timeout_ms")]
        timeout_ms: u64,
    },
    Start {
        id: String,
        url: String,
        out_dir: String,
        #[serde(default)]
        start_number: u32,
        #[serde(default)]
        discontinuity: bool,
        #[serde(default = "default_segment_seconds")]
        segment_seconds: u32,
        #[serde(default)]
        headers: HashMap<String, String>,
        #[serde(default)]
        proxy: Option<String>,
        #[serde(default)]
        protocol: Option<String>,
        #[serde(default)]
        container: Option<String>,
        #[serde(default = "default_rw_timeout_ms")]
        rw_timeout_ms: u64,
        #[serde(default)]
        log_path: Option<String>,
    },
    Wait {
        id: String,
    },
    Stop {
        id: String,
    },
    Shutdown,
}

const fn default_probe_timeout_ms() -> u64 {
    8_000
}

const fn default_segment_seconds() -> u32 {
    20
}

const fn default_rw_timeout_ms() -> u64 {
    20_000
}

#[derive(Debug, Clone, Serialize)]
struct JobCompletion {
    exit_code: i32,
    reason: String,
    segments_written: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    video_codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio_codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

struct JobEntry {
    stop_tx: watch::Sender<bool>,
    done_rx: watch::Receiver<Option<JobCompletion>>,
}

struct DaemonState {
    pool: HttpClientPool,
    jobs: Mutex<HashMap<String, JobEntry>>,
    shutdown_tx: watch::Sender<bool>,
}

impl DaemonState {
    fn new(pool: HttpClientPool, shutdown_tx: watch::Sender<bool>) -> Self {
        Self {
            pool,
            jobs: Mutex::new(HashMap::new()),
            shutdown_tx,
        }
    }

    async fn stop_all_jobs(&self) {
        let receivers: Vec<watch::Receiver<Option<JobCompletion>>> = {
            let guard = self.jobs.lock().await;
            guard
                .values()
                .map(|entry| {
                    let _ = entry.stop_tx.send(true);
                    entry.done_rx.clone()
                })
                .collect()
        };

        for mut rx in receivers {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                loop {
                    if rx.borrow().is_some() {
                        break;
                    }
                    if rx.changed().await.is_err() {
                        break;
                    }
                }
            })
            .await;
        }
    }
}

/// Run the multi-stream daemon on `listen` (Unix socket path on Unix, or `127.0.0.1:<port>`).
pub async fn run_daemon(listen: &str) -> Result<()> {
    let pool = HttpClientPool::new()?;
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let state = Arc::new(DaemonState::new(pool, shutdown_tx.clone()));

    // Trigger graceful shutdown on Ctrl-C / SIGTERM
    {
        let tx = shutdown_tx.clone();
        tokio::spawn(async move {
            wait_os_shutdown_signal().await;
            let _ = tx.send(true);
        });
    }

    #[cfg(unix)]
    if listen.starts_with('/') || listen.starts_with("./") || listen.starts_with("unix://") {
        let sock_path = listen.strip_prefix("unix://").unwrap_or(listen);
        let path_buf = PathBuf::from(sock_path);
        if let Some(parent) = path_buf.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let _ = tokio::fs::remove_file(&path_buf).await;
        let listener = tokio::net::UnixListener::bind(&path_buf)?;
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                tokio::fs::set_permissions(&path_buf, std::fs::Permissions::from_mode(0o600)).await;
        }
        println!("READY unix://{}", path_buf.display());
        let _ = std::io::stdout().flush();

        loop {
            tokio::select! {
                biased;
                _ = wait_shutdown(&mut shutdown_rx) => break,
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, _)) => {
                            let st = Arc::clone(&state);
                            tokio::spawn(async move {
                                let _ = handle_connection(stream, st).await;
                            });
                        }
                        Err(_) => break,
                    }
                }
            }
        }
        state.stop_all_jobs().await;
        let _ = tokio::fs::remove_file(&path_buf).await;
        return Ok(());
    }

    // Loopback TCP listener (Windows + fallback on Unix)
    let tcp_addr = listen.strip_prefix("tcp://").unwrap_or(listen);
    let listener = TcpListener::bind(tcp_addr).await?;
    let local_addr = listener.local_addr()?;
    println!("READY tcp://{local_addr}");
    let _ = std::io::stdout().flush();

    loop {
        tokio::select! {
            biased;
            _ = wait_shutdown(&mut shutdown_rx) => break,
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _)) => {
                        let _ = stream.set_nodelay(true);
                        let st = Arc::clone(&state);
                        tokio::spawn(async move {
                            let _ = handle_connection(stream, st).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        }
    }

    state.stop_all_jobs().await;
    Ok(())
}

async fn wait_shutdown(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
}

async fn wait_os_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = term.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

async fn handle_connection<S>(stream: S, state: Arc<DaemonState>) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (reader, mut writer) = tokio::io::split(stream);
    let mut lines = BufReader::new(reader).lines();

    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<RpcRequest>(trimmed) {
            Ok(req) => dispatch_rpc(req, Arc::clone(&state)).await,
            Err(e) => serde_json::json!({
                "ok": false,
                "error": format!("invalid rpc json: {e}"),
            }),
        };
        let mut out = serde_json::to_string(&resp).unwrap_or_else(|_| r#"{"ok":false}"#.to_owned());
        out.push('\n');
        if writer.write_all(out.as_bytes()).await.is_err() {
            break;
        }
        let _ = writer.flush().await;
    }
    Ok(())
}

async fn dispatch_rpc(req: RpcRequest, state: Arc<DaemonState>) -> serde_json::Value {
    match req {
        RpcRequest::Health => {
            let active = {
                let guard = state.jobs.lock().await;
                guard
                    .values()
                    .filter(|j| j.done_rx.borrow().is_none())
                    .count()
            };
            serde_json::json!({
                "ok": true,
                "version": env!("CARGO_PKG_VERSION"),
                "active_streams": active,
            })
        }
        RpcRequest::Probe {
            url,
            protocol,
            headers,
            proxy,
            timeout_ms,
        } => {
            let hdr_vec: Vec<(String, String)> = headers.into_iter().collect();
            let proto = InputProtocol::from_opt_str(protocol.as_deref());
            match run_probe(
                &state.pool,
                &url,
                proto,
                &hdr_vec,
                proxy.as_deref(),
                timeout_ms,
            )
            .await
            {
                Ok(out) => serde_json::json!({
                    "ok": true,
                    "has_video": out.has_video,
                    "codec": out.codec.map(crate::mpegts::VideoCodec::as_str),
                    "protocol": out.protocol,
                }),
                Err(err) => serde_json::json!({
                    "ok": false,
                    "has_video": false,
                    "unsupported": err.is_unsupported(),
                    "reason": err.reason_code(),
                    "error": err.to_string(),
                }),
            }
        }
        RpcRequest::Start {
            id,
            url,
            out_dir,
            start_number,
            discontinuity,
            segment_seconds,
            headers,
            proxy,
            protocol,
            container,
            rw_timeout_ms,
            log_path,
        } => {
            let record_req = RecordRequest {
                url,
                out_dir: PathBuf::from(out_dir),
                start_number,
                discontinuity,
                segment_seconds,
                headers: headers.into_iter().collect(),
                proxy,
                protocol: InputProtocol::from_opt_str(protocol.as_deref()),
                rw_timeout_ms,
                container: ContainerFormat::from_opt_str(container.as_deref()),
            };

            let (stop_tx, stop_rx) = watch::channel(false);
            let (done_tx, done_rx) = watch::channel(None);

            {
                let mut guard = state.jobs.lock().await;
                // Prune completed stale jobs beyond 64 entries to avoid unbounded map growth.
                if guard.len() > 64 {
                    guard.retain(|_, v| v.done_rx.borrow().is_none());
                }
                guard.insert(
                    id.clone(),
                    JobEntry {
                        stop_tx,
                        done_rx,
                    },
                );
            }

            let st = Arc::clone(&state);
            let job_id = id.clone();
            tokio::spawn(async move {
                let completion = match run_record(&st.pool, &record_req, stop_rx).await {
                    Ok(outcome) => JobCompletion {
                        exit_code: 0,
                        reason: if outcome.stopped {
                            "stopped".to_owned()
                        } else {
                            "eof".to_owned()
                        },
                        segments_written: outcome.segments_written,
                        resolution: outcome.resolution,
                        video_codec: outcome.video_codec,
                        audio_codec: outcome.audio_codec,
                        error: None,
                    },
                    Err(err) => {
                        let msg = err.to_string();
                        if let Some(lp) = log_path.as_deref() {
                            append_job_log(lp, &job_id, &msg);
                        }
                        JobCompletion {
                            exit_code: if err.is_unsupported() {
                                EXIT_CODE_UNSUPPORTED
                            } else {
                                1
                            },
                            reason: err.reason_code().to_owned(),
                            segments_written: 0,
                            resolution: None,
                            video_codec: None,
                            audio_codec: None,
                            error: Some(msg),
                        }
                    }
                };
                let _ = done_tx.send(Some(completion));
            });

            serde_json::json!({ "ok": true, "id": id })
        }
        RpcRequest::Wait { id } => {
            let maybe_rx = {
                let guard = state.jobs.lock().await;
                guard.get(&id).map(|e| e.done_rx.clone())
            };
            let Some(mut rx) = maybe_rx else {
                return serde_json::json!({
                    "ok": true,
                    "id": id,
                    "exit_code": 0,
                    "reason": "unknown_or_reaped",
                    "segments_written": 0,
                });
            };
            let completion = loop {
                if let Some(done) = rx.borrow().clone() {
                    break done;
                }
                if rx.changed().await.is_err() {
                    break JobCompletion {
                        exit_code: 1,
                        reason: "channel_closed".to_owned(),
                        segments_written: 0,
                        resolution: None,
                        video_codec: None,
                        audio_codec: None,
                        error: None,
                    };
                }
            };
            {
                let mut guard = state.jobs.lock().await;
                guard.remove(&id);
            }
            serde_json::json!({
                "ok": true,
                "id": id,
                "exit_code": completion.exit_code,
                "reason": completion.reason,
                "segments_written": completion.segments_written,
                "resolution": completion.resolution,
                "video_codec": completion.video_codec,
                "audio_codec": completion.audio_codec,
                "error": completion.error,
            })
        }
        RpcRequest::Stop { id } => {
            let found = {
                let guard = state.jobs.lock().await;
                if let Some(entry) = guard.get(&id) {
                    let _ = entry.stop_tx.send(true);
                    true
                } else {
                    false
                }
            };
            serde_json::json!({ "ok": true, "id": id, "found": found })
        }
        RpcRequest::Shutdown => {
            let _ = state.shutdown_tx.send(true);
            serde_json::json!({ "ok": true })
        }
    }
}

fn append_job_log(log_path: &str, job_id: &str, msg: &str) {
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(f, "[streamkeeper-transmuxer job={job_id}] {msg}");
    }
}

impl From<TransmuxError> for std::io::Error {
    fn from(e: TransmuxError) -> Self {
        std::io::Error::other(e.to_string())
    }
}
