//! FFmpeg live recording supervisor for StreamKeeper Edge Worker.
//!
//! Async FFmpeg recording supervisor with:
//! - Zero-copy streaming segment uploads (`64 KiB` chunk buffer)
//! - Cooperative `CancellationToken` graceful drain (salvage + flush + finish-job)
//! - Non-blocking filesystem & subprocess orchestration with `kill_on_drop(true)`

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use streamkeeper_transmuxer::fmp4::ContainerFormat;
use streamkeeper_transmuxer::http_client::HttpClientPool;
use streamkeeper_transmuxer::pipeline::{run_record, InputProtocol, RecordOutcome, RecordRequest};
use streamkeeper_transmuxer::sps::{
    probe_fmp4_init_metadata, probe_ts_bytes_metadata, StreamMetadata,
};
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use tracing::{error, info, warn};

use crate::api_types::{
    ClaimedSession, FinishJobRequest, ProgressReportRequest, ProgressReportResponse,
    RefreshStreamRequest, RefreshStreamResponse, StreamCandidate,
};
use crate::config::{
    is_safe_id, is_safe_public_url, redact_url_for_log, BROWSER_USER_AGENT,
    FLOOD_MAX_RESPECT_SECONDS, MAX_FAILED_SPAWNS, NO_DATA_WATCHDOG_SECONDS,
};
use crate::error::{EdgeError, Result};
use crate::exporter::terminate_child;
use crate::hls::{append_salvaged_playlist_entry, measure_hls_duration, parse_segment_number};
use crate::master_client::{MasterClient, MultipartUpload};
use crate::retained::{
    is_terminal_session_status, list_init_files, list_media_segments, parse_retry_after_from_body,
    post_segment, save_retained_state_with_inits, FloodGate, UploadOutcome,
};
use crate::telemetry::scratch_free_gb_sync;
use crate::tiktok_resolver::{resolve_candidates_via_worker_url, resolve_tiktok_direct};

/// Minimum free scratch disk space (GiB) required to keep recording while segments are retained locally.
const MIN_SCRATCH_FREE_GB: f64 = 0.5;

/// Repair TikTok HLS GOP packets missing PTS without disturbing B-frame order.
const HLS_PTS_REPAIR_BSF: &str = "setts=pts=if(eq(PTS\\,NOPTS)\\,PREV_OUTPTS+DURATION\\,PTS)";
const TIKTOK_REFERER: &str = "https://www.tiktok.com/";

/// Shared dependencies & runtime configuration for a recording session.
pub struct RecordingContext<'a> {
    pub client: &'a MasterClient,
    pub public_client: &'a reqwest::Client,
    pub flood_gate: &'a FloodGate,
    pub node_name: &'a str,
    pub scratch_dir: &'a Path,
    pub hls_segment_seconds: u32,
    pub hls_container: &'a str,
    pub recorder_engine: &'a str,
    pub resolver_url: &'a str,
    pub resolver_key: &'a str,
}

static TRANSMUXER_POOL: OnceLock<std::result::Result<Arc<HttpClientPool>, String>> =
    OnceLock::new();

fn shared_transmuxer_pool() -> std::result::Result<Arc<HttpClientPool>, String> {
    TRANSMUXER_POOL
        .get_or_init(|| {
            HttpClientPool::new()
                .map(Arc::new)
                .map_err(|err| err.to_string())
        })
        .clone()
}

struct CaptureExit {
    code: Option<i32>,
    unsupported: bool,
    outcome: Option<RecordOutcome>,
}

enum CaptureTask {
    Rust {
        stop_tx: watch::Sender<bool>,
        handle: Option<JoinHandle<streamkeeper_transmuxer::error::Result<RecordOutcome>>>,
    },
    Ffmpeg(Box<Child>),
}

impl CaptureTask {
    fn engine_name(&self) -> &'static str {
        match self {
            Self::Rust { .. } => "rust",
            Self::Ffmpeg(_) => "ffmpeg",
        }
    }

    fn pid(&self) -> u32 {
        match self {
            Self::Rust { .. } => std::process::id(),
            Self::Ffmpeg(c) => c.id().unwrap_or(0),
        }
    }

    async fn try_finish(&mut self) -> Option<CaptureExit> {
        match self {
            Self::Rust { handle, .. } => {
                let is_done = handle.as_ref().is_some_and(JoinHandle::is_finished);
                if !is_done {
                    return None;
                }
                let Some(h) = handle.take() else {
                    return Some(CaptureExit {
                        code: Some(0),
                        unsupported: false,
                        outcome: None,
                    });
                };
                match h.await {
                    Ok(Ok(outcome)) => Some(CaptureExit {
                        code: Some(0),
                        unsupported: false,
                        outcome: Some(outcome),
                    }),
                    Ok(Err(err)) => Some(CaptureExit {
                        code: Some(err.exit_code()),
                        unsupported: err.is_unsupported(),
                        outcome: None,
                    }),
                    Err(_) => Some(CaptureExit {
                        code: Some(1),
                        unsupported: false,
                        outcome: None,
                    }),
                }
            }
            Self::Ffmpeg(child) => match child.try_wait() {
                Ok(Some(status)) => Some(CaptureExit {
                    code: status.code(),
                    unsupported: false,
                    outcome: None,
                }),
                Ok(None) => None,
                Err(_) => Some(CaptureExit {
                    code: Some(1),
                    unsupported: false,
                    outcome: None,
                }),
            },
        }
    }

    async fn stop_graceful(&mut self, grace: Duration) -> Option<RecordOutcome> {
        match self {
            Self::Rust { stop_tx, handle } => {
                let _ = stop_tx.send(true);
                if let Some(mut h) = handle.take() {
                    match timeout(grace, &mut h).await {
                        Ok(Ok(Ok(outcome))) => return Some(outcome),
                        Ok(_) => {}
                        Err(_) => {
                            h.abort();
                        }
                    }
                }
                None
            }
            Self::Ffmpeg(child) => {
                terminate_child(child, grace).await;
                None
            }
        }
    }
}

async fn list_finished_segs(sdir: &Path) -> Vec<String> {
    let mut rd = match tokio::fs::read_dir(sdir).await {
        Ok(rd) => rd,
        Err(_) => return Vec::new(),
    };
    let mut names = Vec::new();
    while let Ok(Some(entry)) = rd.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        if parse_segment_number(&name).is_some() {
            names.push(name);
        }
    }
    names.sort();
    names
}

async fn probe_duration(path: &Path, probe_timeout: Duration) -> f64 {
    let child = match Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            "-i",
        ])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return 0.0,
    };

    match timeout(probe_timeout, child.wait_with_output()).await {
        Ok(Ok(out)) => String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite() && *v > 0.0)
            .unwrap_or(0.0),
        _ => 0.0,
    }
}

/// Rescue playable `.ts.tmp` segments left behind when FFmpeg stops mid-segment.
pub async fn salvage_tmp_segments(sdir: &Path, playlist_path: &Path) -> usize {
    let mut rd = match tokio::fs::read_dir(sdir).await {
        Ok(rd) => rd,
        Err(_) => return 0,
    };
    let mut entries = Vec::new();
    while let Ok(Some(entry)) = rd.next_entry().await {
        entries.push(entry.file_name().to_string_lossy().into_owned());
    }
    entries.sort();

    let mut rescued = 0usize;
    for name in entries {
        let Some(final_name) = name.strip_suffix(".ts.tmp") else {
            continue;
        };
        let final_name = format!("{final_name}.ts");
        if parse_segment_number(&final_name).is_none() {
            continue;
        }
        let tmp_path = sdir.join(&name);
        let final_path = sdir.join(&final_name);
        let duration = probe_duration(&tmp_path, Duration::from_secs(10)).await;
        if duration <= 0.0 {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            continue;
        }
        if tokio::fs::rename(&tmp_path, &final_path).await.is_err() {
            continue;
        }
        if tokio::fs::try_exists(playlist_path).await.unwrap_or(false) {
            let pl = playlist_path.to_path_buf();
            let fname = final_name.clone();
            let _ = tokio::task::spawn_blocking(move || {
                append_salvaged_playlist_entry(&pl, &fname, duration)
            })
            .await;
        }
        rescued += 1;
    }
    rescued
}

async fn extract_and_upload_thumbnail(
    client: &MasterClient,
    session_id: &str,
    sdir: &Path,
    seg_file: &Path,
    seg_filename: &str,
) -> Option<String> {
    let thumb_file = sdir.join("thumb.jpg");
    // Standalone `.m4s` CMAF fragments cannot be decoded without their `init*.mp4` box;
    // concatenate the matching initialization segment + fragment into a temporary `.mp4`.
    let temp_combined = if seg_filename.to_ascii_lowercase().ends_with(".m4s") {
        let inits = list_init_files(sdir).await;
        let matching_init = inits
            .iter()
            .rev()
            .find(|name| name.eq_ignore_ascii_case("init.mp4"))
            .or_else(|| inits.first())
            .cloned();
        if let Some(init_name) = matching_init {
            let init_path = sdir.join(init_name);
            if let (Ok(mut init_bytes), Ok(seg_bytes)) = (
                tokio::fs::read(&init_path).await,
                tokio::fs::read(seg_file).await,
            ) {
                init_bytes.extend_from_slice(&seg_bytes);
                let combined_path = sdir.join(".thumb_src.mp4");
                if tokio::fs::write(&combined_path, &init_bytes).await.is_ok() {
                    Some(combined_path)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };
    let input_path = temp_combined.as_deref().unwrap_or(seg_file);
    let attempts: [&[&str]; 2] = [&["-ss", "0.5"], &[]];

    for ss_args in attempts {
        let mut cmd = Command::new("ffmpeg");
        cmd.args([
            "-y",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-threads",
            "1",
            "-skip_frame",
            "nokey",
        ])
        .args(ss_args)
        .arg("-i")
        .arg(input_path)
        .args(["-frames:v", "1", "-q:v", "2"])
        .arg(&thumb_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);

        if let Ok(mut child) = cmd.spawn() {
            if timeout(Duration::from_secs(15), child.wait())
                .await
                .is_err()
            {
                terminate_child(&mut child, Duration::from_secs(1)).await;
            }
        }

        if tokio::fs::metadata(&thumb_file)
            .await
            .is_ok_and(|m| m.len() > 0)
        {
            break;
        }
    }

    let result = if tokio::fs::metadata(&thumb_file)
        .await
        .is_ok_and(|m| m.len() > 0)
    {
        match tokio::fs::read(&thumb_file).await {
            Ok(bytes) => {
                let upload = MultipartUpload {
                    path: "/api/v1/nodes/upload-segment",
                    text_fields: &[("session_id", session_id), ("filename", "thumb.jpg")],
                    file_field: "file",
                    filename: "thumb.jpg",
                    mime_type: "image/jpeg",
                    timeout: Duration::from_secs(30),
                };
                match client.post_multipart_bytes(&upload, bytes).await {
                    Ok(resp) if resp.status().is_success() => {
                        info!(
                            session_id = session_id,
                            seg = seg_filename,
                            "thumbnail_extracted_and_uploaded"
                        );
                        Some(format!("{session_id}/thumb.jpg"))
                    }
                    Ok(resp) => {
                        warn!(
                            session_id = session_id,
                            status = resp.status().as_u16(),
                            "thumbnail_upload_rejected"
                        );
                        None
                    }
                    Err(err) => {
                        warn!(session_id = session_id, error = %err, "thumbnail_error");
                        None
                    }
                }
            }
            Err(err) => {
                warn!(session_id = session_id, error = %err, "thumbnail_error");
                None
            }
        }
    } else {
        None
    };

    let _ = tokio::fs::remove_file(&thumb_file).await;
    if let Some(combined_path) = temp_combined {
        let _ = tokio::fs::remove_file(&combined_path).await;
    }
    result
}

/// Build FFmpeg argument vector for live FLV/HLS recording into MPEG-TS or fMP4 HLS segments.
#[allow(clippy::too_many_arguments)]
pub fn build_ffmpeg_record_args(
    stream_url: &str,
    is_hls: bool,
    sdir: &Path,
    out_m3u8: &Path,
    next_start: u64,
    hls_segment_seconds: u32,
    hls_container: &str,
    headers_str: &str,
    referer: &str,
) -> Vec<String> {
    let mut seg_flags = String::from("append_list+omit_endlist+independent_segments+temp_file");
    if next_start > 0 {
        seg_flags.push_str("+discont_start");
    }

    let mut args: Vec<String> = vec![
        "-nostdin".into(),
        "-loglevel".into(),
        "warning".into(),
        "-protocol_whitelist".into(),
        "http,https,tcp,tls,crypto".into(),
        "-user_agent".into(),
        BROWSER_USER_AGENT.into(),
        "-referer".into(),
        referer.into(),
        "-headers".into(),
        headers_str.into(),
        "-rw_timeout".into(),
        "15000000".into(),
        "-reconnect".into(),
        "1".into(),
        "-reconnect_streamed".into(),
        "1".into(),
        "-reconnect_delay_max".into(),
        "10".into(),
    ];

    if is_hls {
        args.extend([
            "-allowed_extensions".into(),
            "ts,m3u8,m4s,mp4,aac,key".into(),
        ]);
    } else {
        args.extend(["-reconnect_at_eof".into(), "1".into()]);
    }

    args.extend(["-i".into(), stream_url.into(), "-c".into(), "copy".into()]);

    if is_hls {
        args.extend(["-bsf:v".into(), HLS_PTS_REPAIR_BSF.into()]);
    }

    let use_fmp4 = ContainerFormat::from_opt_str(Some(hls_container)) == ContainerFormat::Fmp4;
    let seg_pattern = if use_fmp4 {
        sdir.join("seg_%05d.m4s").to_string_lossy().into_owned()
    } else {
        sdir.join("seg_%05d.ts").to_string_lossy().into_owned()
    };
    let m3u8_str = out_m3u8.to_string_lossy().into_owned();

    args.extend([
        "-f".into(),
        "hls".into(),
        "-hls_time".into(),
        hls_segment_seconds.to_string(),
        "-hls_list_size".into(),
        "0".into(),
        "-hls_segment_type".into(),
        if use_fmp4 {
            "fmp4".into()
        } else {
            "mpegts".into()
        },
    ]);
    if use_fmp4 {
        let init_name = if next_start == 0 {
            "init.mp4".to_owned()
        } else {
            format!("init_{next_start:05}.mp4")
        };
        args.extend(["-hls_fmp4_init_filename".into(), init_name]);
    }
    args.extend([
        "-hls_flags".into(),
        seg_flags,
        "-hls_start_number_source".into(),
        "generic".into(),
        "-start_number".into(),
        next_start.to_string(),
        "-hls_segment_filename".into(),
        seg_pattern,
        m3u8_str,
    ]);

    args
}

async fn gather_initial_candidates(
    ctx: &RecordingContext<'_>,
    session: &ClaimedSession,
    platform_str: &str,
    username: &str,
    initial_room_id: Option<String>,
    session_id: &str,
) -> (Vec<StreamCandidate>, Option<String>) {
    let mut room_id = initial_room_id;
    let mut candidates: Vec<StreamCandidate> = Vec::new();

    if !session.stream_urls.is_empty() {
        for entry in &session.stream_urls {
            if !entry.url.trim().is_empty() {
                candidates.push(entry.clone());
            }
        }
    } else if let Some(ref u) = session.stream_url {
        let trimmed = u.trim();
        if !trimmed.is_empty() {
            candidates.push(StreamCandidate {
                url: trimmed.to_owned(),
                protocol: if trimmed.contains(".m3u8") {
                    "hls".to_owned()
                } else {
                    "flv".to_owned()
                },
                quality: "source".to_owned(),
            });
        }
    }

    let is_tiktok = platform_str.is_empty() || platform_str.eq_ignore_ascii_case("tiktok");

    if candidates.is_empty() && !ctx.resolver_url.is_empty() && is_tiktok {
        let (worker_cands, worker_room, _) = resolve_candidates_via_worker_url(
            ctx.public_client,
            ctx.resolver_url,
            username,
            room_id.as_deref(),
            ctx.resolver_key,
            false,
        )
        .await;
        if !worker_cands.is_empty() {
            candidates.extend(worker_cands);
            if room_id.is_none() {
                room_id = worker_room;
            }
            info!(
                session_id = session_id,
                count = candidates.len(),
                room_id = room_id.as_deref().unwrap_or(""),
                "worker_resolver_edge_resolution_succeeded"
            );
        }
    }

    if candidates.is_empty() && is_tiktok {
        let (direct_cands, new_room_id) =
            resolve_tiktok_direct(ctx.public_client, username, room_id.as_deref()).await;
        if !direct_cands.is_empty() {
            candidates.extend(direct_cands);
            if room_id.is_none() {
                room_id = new_room_id;
            }
            info!(
                session_id = session_id,
                count = candidates.len(),
                room_id = room_id.as_deref().unwrap_or(""),
                "direct_edge_resolution_succeeded"
            );
        }
    }

    // Prefer FLV over HLS while preserving relative quality ordering
    candidates.sort_by_key(|c| if c.is_flv() { 0_u8 } else { 1_u8 });
    (candidates, room_id)
}

async fn refresh_candidates(
    ctx: &RecordingContext<'_>,
    session_id: &str,
    platform_str: &str,
    username: &str,
    room_id: Option<&str>,
) -> (Vec<StreamCandidate>, Option<bool>) {
    let mut cands: Vec<StreamCandidate> = Vec::new();
    let mut live: Option<bool> = None;

    let req = RefreshStreamRequest {
        node_name: ctx.node_name.to_owned(),
        session_id: session_id.to_owned(),
    };
    match ctx
        .client
        .post_json(
            "/api/v1/nodes/refresh-stream",
            &req,
            Duration::from_secs(20),
        )
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(data) = resp.json::<RefreshStreamResponse>().await {
                cands = data
                    .candidates
                    .into_iter()
                    .filter(|c| !c.url.trim().is_empty())
                    .collect();
                live = data.is_live;
            }
        }
        Ok(resp) => {
            warn!(
                session_id = session_id,
                status = resp.status().as_u16(),
                "refresh_stream_rejected"
            );
        }
        Err(err) => {
            warn!(session_id = session_id, error = %err, "refresh_stream_error");
        }
    }

    let is_tiktok = platform_str.is_empty() || platform_str.eq_ignore_ascii_case("tiktok");

    if cands.is_empty() && live != Some(false) && !ctx.resolver_url.is_empty() && is_tiktok {
        let (worker_cands, _, w_live) = resolve_candidates_via_worker_url(
            ctx.public_client,
            ctx.resolver_url,
            username,
            room_id,
            ctx.resolver_key,
            true,
        )
        .await;
        if !worker_cands.is_empty() {
            cands = worker_cands;
            live = Some(true);
            info!(
                session_id = session_id,
                count = cands.len(),
                "refresh_stream_worker_recovered"
            );
        } else if w_live == Some(false) {
            live = Some(false);
        }
    }

    if cands.is_empty() && live != Some(false) && is_tiktok {
        let (direct_cands, _) = resolve_tiktok_direct(ctx.public_client, username, room_id).await;
        if !direct_cands.is_empty() {
            cands = direct_cands;
            live = Some(true);
            info!(
                session_id = session_id,
                count = cands.len(),
                "refresh_stream_direct_recovered"
            );
        }
    }

    (cands, live)
}

async fn upload_manifest_to_master(
    client: &MasterClient,
    session_id: &str,
    out_m3u8: &Path,
) -> UploadOutcome {
    if !tokio::fs::try_exists(out_m3u8).await.unwrap_or(false) {
        return UploadOutcome::Fail;
    }

    let manifest_content = match tokio::fs::read_to_string(out_m3u8).await {
        Ok(c) => c,
        Err(err) => {
            warn!(
                session_id = session_id,
                error = %err,
                "upload_manifest_read_error"
            );
            return UploadOutcome::Fail;
        }
    };

    for attempt in 1_u64..=3 {
        let form = [
            ("session_id", session_id),
            ("manifest_content", manifest_content.as_str()),
        ];
        match client
            .post_form(
                "/api/v1/nodes/upload-manifest",
                &form,
                Duration::from_secs(60),
            )
            .await
        {
            Ok(resp) => {
                let status = resp.status();
                if status.is_success() {
                    return UploadOutcome::Ok;
                }
                let code = status.as_u16();
                let body = resp.text().await.unwrap_or_default();
                if code == 429 {
                    return UploadOutcome::Flood(parse_retry_after_from_body(&body, 0.0));
                }
                let detail: String = body.chars().take(200).collect();
                warn!(
                    session_id = session_id,
                    status = code,
                    detail = %detail,
                    attempt = attempt,
                    "upload_manifest_rejected"
                );
                if is_terminal_session_status(code) {
                    return UploadOutcome::Terminal(code);
                }
                if code < 500 {
                    return UploadOutcome::Fail;
                }
            }
            Err(err) => {
                let snippet: String = err.to_string().chars().take(200).collect();
                warn!(
                    session_id = session_id,
                    error = %snippet,
                    attempt = attempt,
                    "upload_manifest_error"
                );
            }
        }
        if attempt < 3 {
            tokio::time::sleep(Duration::from_secs(attempt)).await;
        }
    }

    UploadOutcome::Fail
}

#[allow(clippy::too_many_arguments)]
async fn retain_and_report(
    ctx: &RecordingContext<'_>,
    sdir: &Path,
    session_id: &str,
    uploaded_sizes: &BTreeMap<String, u64>,
    uploaded_inits: &BTreeMap<String, u64>,
    duration_seconds: u64,
    thumbnail_key: Option<&str>,
    media_meta: &StreamMetadata,
    manifest_uploaded: bool,
    unuploaded_count: usize,
    reason: &str,
) {
    if let Err(err) = save_retained_state_with_inits(
        sdir,
        session_id,
        ctx.node_name,
        uploaded_sizes,
        uploaded_inits,
        duration_seconds,
        thumbnail_key,
        Some(media_meta),
        reason,
        manifest_uploaded,
        None,
    )
    .await
    {
        error!(session_id = session_id, error = %err, "write_retained_marker_failed");
    }

    let mut total_local_bytes = 0_u64;
    for seg in list_media_segments(sdir).await {
        if let Ok(meta) = tokio::fs::metadata(sdir.join(&seg)).await {
            total_local_bytes = total_local_bytes.saturating_add(meta.len());
        }
    }

    warn!(
        session_id = session_id,
        unuploaded_segments = unuploaded_count,
        uploaded_segments = uploaded_sizes.len(),
        local_bytes = total_local_bytes,
        reason = reason,
        "recording_footage_retained"
    );

    // Report `phase="retrying"` instead of `finish-job(status="failed")`:
    // marking the session `failed` would permanently close it on Master and cause every
    // subsequent sweeper upload to fail with 409 Session is not active. `phase="retrying"`
    // transitions the session to `finalizing` so uploads stay open while the sweeper flushes.
    let retry_req = ProgressReportRequest {
        session_id: session_id.to_owned(),
        node_name: ctx.node_name.to_owned(),
        phase: "retrying".to_owned(),
        progress_done: uploaded_sizes.len() as u64,
        progress_total: Some((uploaded_sizes.len() + unuploaded_count) as u64),
        progress_bytes_done: Some(uploaded_sizes.values().copied().sum()),
    };
    let _ = ctx
        .client
        .post_json(
            "/api/v1/nodes/report-progress",
            &retry_req,
            Duration::from_secs(15),
        )
        .await;
}


/// On master-terminal/finish failure, preserve any locally-held unuploaded
/// segments via the retained marker (sweeper quarantines on terminal reject)
/// instead of deleting the only copy. Returns true when retained.
async fn retain_unuploaded_on_terminal(
    ctx: &RecordingContext<'_>,
    sdir: &Path,
    session_id: &str,
    state: &SessionUploadState,
    duration_seconds: u64,
    reason: &str,
) -> bool {
    let unuploaded: Vec<String> = list_media_segments(sdir)
        .await
        .into_iter()
        .filter(|seg| !state.uploaded_segments.contains(seg))
        .collect();
    if unuploaded.is_empty() {
        return false;
    }
    retain_and_report(
        ctx,
        sdir,
        session_id,
        &state.uploaded_sizes,
        &state.uploaded_inits,
        duration_seconds,
        state.thumbnail_key.as_deref(),
        &state.media_meta,
        false,
        unuploaded.len(),
        reason,
    )
    .await;
    true
}

/// Mutable state for segment tracking & flood control inside a single recording session.
struct SessionUploadState {
    uploaded_segments: HashSet<String>,
    uploaded_sizes: BTreeMap<String, u64>,
    uploaded_inits: BTreeMap<String, u64>,
    thumbnail_key: Option<String>,
    media_meta: StreamMetadata,
    ts_probe_attempts: u8,
    total_bytes: u64,
    local_flood_until: Option<Instant>,
    /// Set when Master returns 404/409/410 (session already closed/reaped/deleted on Master).
    session_terminated: bool,
}

impl SessionUploadState {
    fn new() -> Self {
        Self {
            uploaded_segments: HashSet::new(),
            uploaded_sizes: BTreeMap::new(),
            uploaded_inits: BTreeMap::new(),
            thumbnail_key: None,
            media_meta: StreamMetadata::default(),
            ts_probe_attempts: 0,
            total_bytes: 0,
            local_flood_until: None,
            session_terminated: false,
        }
    }

    /// Upload any new CMAF `init*.mp4` files before media segments are uploaded.
    /// Keeps `init*.mp4` on local scratch until session cleanup so thumbnails & respawns can read it.
    async fn sync_init_files(&mut self, ctx: &RecordingContext<'_>, session_id: &str, sdir: &Path) {
        if self.session_terminated || self.is_flood_paused() || ctx.flood_gate.is_paused() {
            return;
        }
        for init_name in list_init_files(sdir).await {
            if self.session_terminated || self.is_flood_paused() || ctx.flood_gate.is_paused() {
                break;
            }
            if self.uploaded_inits.contains_key(&init_name) {
                continue;
            }
            let init_path = sdir.join(&init_name);
            let Ok(meta) = tokio::fs::metadata(&init_path).await else {
                continue;
            };
            let init_size = meta.len();
            if init_size == 0 {
                continue;
            }
            if self.media_meta.resolution.is_none()
                || self.media_meta.video_codec.is_none()
                || self.media_meta.audio_codec.is_none()
            {
                if let Ok(bytes) = tokio::fs::read(&init_path).await {
                    let probed = probe_fmp4_init_metadata(&bytes);
                    self.media_meta.merge_from(&probed);
                }
            }
            match post_segment(ctx.client, session_id, &init_path, &init_name).await {
                UploadOutcome::Ok => {
                    self.uploaded_inits.insert(init_name, init_size);
                    self.total_bytes = self.total_bytes.saturating_add(init_size);
                }
                UploadOutcome::Flood(retry_after) => {
                    self.record_flood(retry_after, ctx.flood_gate);
                    break;
                }
                UploadOutcome::Terminal(code) => {
                    self.session_terminated = true;
                    warn!(
                        session_id = session_id,
                        init = init_name,
                        status = code,
                        "realtime_upload_init_session_terminated"
                    );
                    break;
                }
                UploadOutcome::Fail => {
                    warn!(
                        session_id = session_id,
                        init = init_name,
                        "realtime_upload_init_error"
                    );
                }
            }
        }
    }

    fn merge_outcome(&mut self, outcome: Option<&RecordOutcome>) {
        let Some(out) = outcome else {
            return;
        };
        self.media_meta.merge_from(&StreamMetadata {
            resolution: out.resolution.clone(),
            video_codec: out.video_codec.clone(),
            audio_codec: out.audio_codec.clone(),
        });
    }

    async fn maybe_probe_ts_header(&mut self, seg_file: &Path) {
        let complete = self.media_meta.resolution.is_some()
            && self.media_meta.video_codec.is_some()
            && self.media_meta.audio_codec.is_some();
        if complete || self.ts_probe_attempts >= 2 {
            return;
        }
        self.ts_probe_attempts = self.ts_probe_attempts.saturating_add(1);
        let Ok(file) = tokio::fs::File::open(seg_file).await else {
            return;
        };
        let mut buf = Vec::with_capacity(64 * 1024);
        if file.take(512 * 1024).read_to_end(&mut buf).await.is_ok() && !buf.is_empty() {
            let detected = probe_ts_bytes_metadata(&buf);
            self.media_meta.merge_from(&detected);
        }
    }

    fn is_flood_paused(&self) -> bool {
        self.local_flood_until
            .is_some_and(|until| Instant::now() < until)
    }

    fn record_flood(&mut self, retry_after: f64, global_gate: &FloodGate) {
        let pause = global_gate.record_flood(retry_after);
        if pause <= 0.0 {
            return;
        }
        let target = Instant::now() + Duration::from_secs_f64(pause);
        self.local_flood_until = Some(match self.local_flood_until {
            Some(existing) if existing > target => existing,
            _ => target,
        });
    }

    async fn upload_segment(
        &mut self,
        ctx: &RecordingContext<'_>,
        session_id: &str,
        sdir: &Path,
        seg_filename: &str,
    ) -> bool {
        let seg_file = sdir.join(seg_filename);
        if self.is_flood_paused() || ctx.flood_gate.is_paused() {
            return false;
        }
        let Ok(meta) = tokio::fs::metadata(&seg_file).await else {
            return false;
        };
        let seg_size = meta.len();

        if seg_filename.to_ascii_lowercase().ends_with(".ts") {
            self.maybe_probe_ts_header(&seg_file).await;
        }

        if self.thumbnail_key.is_none() {
            self.thumbnail_key =
                extract_and_upload_thumbnail(ctx.client, session_id, sdir, &seg_file, seg_filename)
                    .await;
        }

        match post_segment(ctx.client, session_id, &seg_file, seg_filename).await {
            UploadOutcome::Ok => {
                self.uploaded_segments.insert(seg_filename.to_owned());
                self.uploaded_sizes
                    .insert(seg_filename.to_owned(), seg_size);
                self.total_bytes = self.total_bytes.saturating_add(seg_size);
                let _ = tokio::fs::remove_file(&seg_file).await;
                true
            }
            UploadOutcome::Flood(retry_after) => {
                self.record_flood(retry_after, ctx.flood_gate);
                let clamped = retry_after.min(FLOOD_MAX_RESPECT_SECONDS);
                warn!(
                    session_id = session_id,
                    seg = seg_filename,
                    pause_seconds = (clamped * 10.0).round() / 10.0,
                    "upload_paused_flood_wait"
                );
                false
            }
            UploadOutcome::Terminal(code) => {
                self.session_terminated = true;
                warn!(
                    session_id = session_id,
                    seg = seg_filename,
                    status = code,
                    "realtime_upload_session_terminated"
                );
                false
            }
            UploadOutcome::Fail => {
                warn!(
                    session_id = session_id,
                    seg = seg_filename,
                    "realtime_upload_segment_error"
                );
                false
            }
        }
    }
}

/// Execute one complete FFmpeg live recording lifecycle on this edge worker node.
pub async fn run_recording_job(
    ctx: &RecordingContext<'_>,
    session: ClaimedSession,
    cancel: CancellationToken,
) -> Result<()> {
    let session_id = session.id.trim().to_owned();
    if !is_safe_id(&session_id) {
        let preview: String = session_id.chars().take(64).collect();
        warn!(session_id = %preview, "rejected_invalid_session_id");
        return Err(EdgeError::InvalidIdentifier {
            kind: "session_id",
            value: preview,
        });
    }

    let username = session
        .external_username
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("unknown")
        .to_owned();
    let platform_str = session.platform.as_deref().unwrap_or("tiktok").to_owned();

    info!(
        session_id = %session_id,
        target = %username,
        room_id = session.room_id.as_deref().unwrap_or(""),
        "starting_recording_job"
    );

    let sdir = ctx.scratch_dir.join(&session_id);
    tokio::fs::create_dir_all(&sdir)
        .await
        .map_err(|source| EdgeError::Io {
            context: "create_recording_scratch_dir",
            source,
        })?;
    let out_m3u8 = sdir.join("index.m3u8");

    let mut state = SessionUploadState::new();
    let mut recorded_seconds: u64 = 0;
    let mut last_exit_code: Option<i32> = None;
    let mut was_cancelled = false;

    let init_progress = ProgressReportRequest {
        session_id: session_id.clone(),
        node_name: ctx.node_name.to_owned(),
        phase: "recording".to_owned(),
        progress_done: 1,
        progress_total: Some(100),
        progress_bytes_done: None,
    };
    let _ = ctx
        .client
        .post_json(
            "/api/v1/nodes/report-progress",
            &init_progress,
            Duration::from_secs(15),
        )
        .await;

    let (mut candidates, room_id) = gather_initial_candidates(
        ctx,
        &session,
        &platform_str,
        &username,
        session.room_id.clone(),
        &session_id,
    )
    .await;

    if candidates.is_empty() {
        warn!(
            session_id = %session_id,
            target = %username,
            "initial_candidates_empty"
        );
    }
    info!(
        session_id = %session_id,
        count = candidates.len(),
        "stream_candidates_ready"
    );

    let headers_str = format!("User-Agent: {BROWSER_USER_AGENT}\r\nReferer: {TIKTOK_REFERER}\r\n");
    let mut failed_urls: HashSet<String> = HashSet::new();
    let mut force_ffmpeg_urls: HashSet<String> = HashSet::new();
    let mut known_segs: HashSet<String> = HashSet::new();
    let mut next_start: u64 = 0;
    let mut failed_spawns: usize = 0;
    let mut respawns: usize = 0;
    let mut stopped = false;

    loop {
        if cancel.is_cancelled() {
            was_cancelled = true;
            break;
        }

        let mut usable: Vec<StreamCandidate> = candidates
            .iter()
            .filter(|c| !failed_urls.contains(&c.url))
            .cloned()
            .collect();

        if usable.is_empty() {
            let (refreshed, is_live_now) = refresh_candidates(
                ctx,
                &session_id,
                &platform_str,
                &username,
                room_id.as_deref(),
            )
            .await;
            if is_live_now == Some(false) {
                info!(
                    session_id = %session_id,
                    respawns = respawns,
                    "live_ended_by_master"
                );
                break;
            }
            if !refreshed.is_empty() {
                candidates = refreshed;
                usable = candidates
                    .iter()
                    .filter(|c| !failed_urls.contains(&c.url))
                    .cloned()
                    .collect();
            }
            if usable.is_empty() {
                warn!(
                    session_id = %session_id,
                    respawns = respawns,
                    "no_usable_stream_candidates"
                );
                break;
            }
        }

        let cand = usable[0].clone();
        let stream_url = cand.url.clone();
        if !is_safe_public_url(&stream_url, false) {
            warn!(
                session_id = %session_id,
                url = %redact_url_for_log(&stream_url),
                "rejected_unsafe_stream_url"
            );
            failed_urls.insert(stream_url);
            failed_spawns += 1;
            if failed_spawns >= MAX_FAILED_SPAWNS {
                break;
            }
            continue;
        }
        let is_hls = cand.is_hls();
        let want_rust = ctx.recorder_engine != "ffmpeg" && !force_ffmpeg_urls.contains(&stream_url);

        let mut capture: CaptureTask = if want_rust {
            match shared_transmuxer_pool() {
                Ok(pool) => {
                    let (stop_tx, stop_rx) = watch::channel(false);
                    let req = RecordRequest {
                        url: stream_url.clone(),
                        out_dir: sdir.clone(),
                        start_number: u32::try_from(next_start).unwrap_or(u32::MAX),
                        discontinuity: next_start > 0,
                        segment_seconds: ctx.hls_segment_seconds,
                        headers: vec![
                            ("User-Agent".to_owned(), BROWSER_USER_AGENT.to_owned()),
                            ("Referer".to_owned(), TIKTOK_REFERER.to_owned()),
                        ],
                        proxy: None,
                        protocol: if is_hls {
                            InputProtocol::Hls
                        } else {
                            InputProtocol::Flv
                        },
                        rw_timeout_ms: 15_000,
                        container: ContainerFormat::from_opt_str(Some(ctx.hls_container)),
                    };
                    let handle =
                        tokio::spawn(async move { run_record(&pool, &req, stop_rx).await });
                    CaptureTask::Rust {
                        stop_tx,
                        handle: Some(handle),
                    }
                }
                Err(err) => {
                    warn!(
                        session_id = %session_id,
                        error = %err,
                        "rust_transmuxer_pool_init_failed_fallback_ffmpeg"
                    );
                    let args = build_ffmpeg_record_args(
                        &stream_url,
                        is_hls,
                        &sdir,
                        &out_m3u8,
                        next_start,
                        ctx.hls_segment_seconds,
                        ctx.hls_container,
                        &headers_str,
                        TIKTOK_REFERER,
                    );
                    match Command::new("ffmpeg")
                        .args(&args)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .kill_on_drop(true)
                        .spawn()
                    {
                        Ok(c) => CaptureTask::Ffmpeg(Box::new(c)),
                        Err(spawn_err) => {
                            error!(
                                session_id = %session_id,
                                error = %spawn_err,
                                "ffmpeg_spawn_failed"
                            );
                            failed_spawns += 1;
                            failed_urls.insert(stream_url);
                            if failed_spawns >= MAX_FAILED_SPAWNS {
                                break;
                            }
                            continue;
                        }
                    }
                }
            }
        } else {
            let args = build_ffmpeg_record_args(
                &stream_url,
                is_hls,
                &sdir,
                &out_m3u8,
                next_start,
                ctx.hls_segment_seconds,
                ctx.hls_container,
                &headers_str,
                TIKTOK_REFERER,
            );
            match Command::new("ffmpeg")
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
            {
                Ok(c) => CaptureTask::Ffmpeg(Box::new(c)),
                Err(err) => {
                    error!(
                        session_id = %session_id,
                        error = %err,
                        "ffmpeg_spawn_failed"
                    );
                    failed_spawns += 1;
                    failed_urls.insert(stream_url);
                    if failed_spawns >= MAX_FAILED_SPAWNS {
                        break;
                    }
                    continue;
                }
            }
        };

        let spawn_known_len = known_segs.len();
        info!(
            session_id = %session_id,
            pid = capture.pid(),
            engine = capture.engine_name(),
            attempt = respawns + 1,
            protocol = %cand.protocol,
            start_number = next_start,
            "ffmpeg_process_started"
        );

        // Initial 4s startup grace (cancellable)
        tokio::select! {
            () = cancel.cancelled() => {
                was_cancelled = true;
                info!(session_id = %session_id, "recording_job_cancelled");
                let out = capture.stop_graceful(Duration::from_secs(5)).await;
                state.merge_outcome(out.as_ref());
                break;
            }
            () = tokio::time::sleep(Duration::from_secs(4)) => {}
        }

        let mut rust_unsupported = false;
        let disk_segs = list_finished_segs(&sdir).await;
        if let Some(exit) = capture.try_finish().await {
            state.merge_outcome(exit.outcome.as_ref());
            last_exit_code = exit.code;
            if exit.unsupported && disk_segs.is_empty() && ctx.recorder_engine != "rust" {
                warn!(
                    session_id = %session_id,
                    url = %redact_url_for_log(&stream_url),
                    "rust_transmuxer_unsupported_fallback_ffmpeg"
                );
                force_ffmpeg_urls.insert(stream_url);
                continue;
            }
            if exit.code != Some(0) && disk_segs.is_empty() {
                warn!(
                    url = %redact_url_for_log(&stream_url),
                    exit_code = last_exit_code.unwrap_or(-1),
                    engine = capture.engine_name(),
                    "candidate_failed_early"
                );
                failed_urls.insert(stream_url);
                failed_spawns += 1;
                if failed_spawns >= MAX_FAILED_SPAWNS {
                    warn!(session_id = %session_id, "spawn_fail_cap_reached");
                    break;
                }
                continue;
            }
        }

        for fname in &disk_segs {
            known_segs.insert(fname.clone());
            if let Some(idx) = parse_segment_number(fname) {
                next_start = next_start.max(idx.saturating_add(1));
            }
        }

        let mut last_seg_count = known_segs.len();
        let mut last_seg_progress = Instant::now();
        let mut last_disk_check = Instant::now();

        loop {
            if let Some(exit) = capture.try_finish().await {
                state.merge_outcome(exit.outcome.as_ref());
                last_exit_code = exit.code;
                rust_unsupported = exit.unsupported;
                break;
            }

            tokio::select! {
                () = cancel.cancelled() => {
                    was_cancelled = true;
                    info!(session_id = %session_id, "recording_job_cancelled");
                    let out = capture.stop_graceful(Duration::from_secs(5)).await;
                    state.merge_outcome(out.as_ref());
                    break;
                }
                () = tokio::time::sleep(Duration::from_secs(4)) => {}
            }

            recorded_seconds = recorded_seconds.saturating_add(4);

            let disk_segs = list_finished_segs(&sdir).await;
            for fname in &disk_segs {
                known_segs.insert(fname.clone());
                if let Some(idx) = parse_segment_number(fname) {
                    next_start = next_start.max(idx.saturating_add(1));
                }
            }

            if known_segs.len() > last_seg_count {
                last_seg_count = known_segs.len();
                last_seg_progress = Instant::now();
            } else if last_seg_progress.elapsed().as_secs_f64() > NO_DATA_WATCHDOG_SECONDS {
                warn!(
                    session_id = %session_id,
                    no_data_seconds = NO_DATA_WATCHDOG_SECONDS,
                    segments_so_far = last_seg_count,
                    "ffmpeg_no_data_watchdog"
                );
                let out = capture.stop_graceful(Duration::from_secs(10)).await;
                state.merge_outcome(out.as_ref());
                break;
            }

            state.sync_init_files(ctx, &session_id, &sdir).await;

            // Pace live uploads to at most 2 segments per 4s tick and check cancellation
            // between uploads so slow VPS/Telegram responses never starve stop signals,
            // progress heartbeats, or the no-data watchdog (any backlog drains next tick
            // and during finalization).
            const MAX_LIVE_UPLOADS_PER_TICK: usize = 2;
            let mut uploaded_this_tick = 0usize;
            for seg in &disk_segs {
                if state.session_terminated
                    || cancel.is_cancelled()
                    || uploaded_this_tick >= MAX_LIVE_UPLOADS_PER_TICK
                {
                    break;
                }
                if !state.uploaded_segments.contains(seg) {
                    state.upload_segment(ctx, &session_id, &sdir, seg).await;
                    uploaded_this_tick += 1;
                }
            }
            if state.session_terminated {
                warn!(
                    session_id = %session_id,
                    "stopping_recording_session_terminated_on_master"
                );
                stopped = true;
                let out = capture.stop_graceful(Duration::from_secs(10)).await;
                state.merge_outcome(out.as_ref());
                break;
            }

            // Guard scratch filesystem from filling up when uploads are paused/failing.
            let has_local_backlog = disk_segs
                .iter()
                .any(|s| !state.uploaded_segments.contains(s));
            if has_local_backlog && last_disk_check.elapsed() >= Duration::from_secs(20) {
                last_disk_check = Instant::now();
                let scratch_check_dir = ctx.scratch_dir.to_path_buf();
                let free_gb =
                    tokio::task::spawn_blocking(move || scratch_free_gb_sync(&scratch_check_dir))
                        .await
                        .unwrap_or(MIN_SCRATCH_FREE_GB + 1.0);
                if free_gb < MIN_SCRATCH_FREE_GB {
                    error!(
                        session_id = %session_id,
                        free_gb = free_gb,
                        min_free_gb = MIN_SCRATCH_FREE_GB,
                        "scratch_disk_low_stopping_recording"
                    );
                    stopped = true;
                    let out = capture.stop_graceful(Duration::from_secs(10)).await;
                    state.merge_outcome(out.as_ref());
                    break;
                }
            }

            let prog_req = ProgressReportRequest {
                session_id: session_id.clone(),
                node_name: ctx.node_name.to_owned(),
                phase: "recording".to_owned(),
                progress_done: recorded_seconds,
                progress_total: None,
                progress_bytes_done: Some(state.total_bytes),
            };
            match ctx
                .client
                .post_json(
                    "/api/v1/nodes/report-progress",
                    &prog_req,
                    Duration::from_secs(15),
                )
                .await
            {
                Ok(resp) => {
                    let code = resp.status().as_u16();
                    let should_stop = if code == 400 || code == 404 {
                        true
                    } else {
                        resp.json::<ProgressReportResponse>()
                            .await
                            .is_ok_and(|p| p.should_stop)
                    };
                    if should_stop {
                        info!(session_id = %session_id, "stop_signal_received");
                        stopped = true;
                        let out = capture.stop_graceful(Duration::from_secs(10)).await;
                        state.merge_outcome(out.as_ref());
                        break;
                    }
                }
                Err(err) => {
                    warn!(session_id = %session_id, error = %err, "report_progress_failed");
                }
            }
        }

        if was_cancelled || stopped {
            break;
        }

        let new_count = known_segs.len().saturating_sub(spawn_known_len);
        if rust_unsupported && new_count == 0 && ctx.recorder_engine != "rust" {
            warn!(
                session_id = %session_id,
                url = %redact_url_for_log(&stream_url),
                "rust_transmuxer_unsupported_fallback_ffmpeg"
            );
            force_ffmpeg_urls.insert(stream_url);
            continue;
        }
        if new_count > 0 {
            failed_spawns = 0;
        } else {
            failed_spawns += 1;
            failed_urls.insert(stream_url);
        }

        if failed_spawns >= MAX_FAILED_SPAWNS {
            warn!(
                session_id = %session_id,
                failed_spawns = failed_spawns,
                "spawn_fail_cap_reached"
            );
            break;
        }

        respawns += 1;
        let (refreshed, is_live_now) = refresh_candidates(
            ctx,
            &session_id,
            &platform_str,
            &username,
            room_id.as_deref(),
        )
        .await;
        if is_live_now == Some(false) {
            info!(
                session_id = %session_id,
                respawns = respawns,
                "live_ended_by_master"
            );
            break;
        }
        if !refreshed.is_empty() {
            candidates = refreshed;
        }

        tokio::select! {
            () = cancel.cancelled() => {
                was_cancelled = true;
                info!(session_id = %session_id, "recording_job_cancelled");
                break;
            }
            () = tokio::time::sleep(Duration::from_secs(3)) => {}
        }
    }

    // ── Finalization (runs identically for normal stop AND graceful shutdown) ──
    if state.session_terminated {
        warn!(
            session_id = %session_id,
            "recording_discarded_session_terminated_on_master"
        );
        if retain_unuploaded_on_terminal(
            ctx,
            &sdir,
            &session_id,
            &state,
            recorded_seconds,
            "session terminated on master with unuploaded segments",
        )
        .await
        {
            return Ok(());
        }
        let _ = tokio::fs::remove_dir_all(&sdir).await;
        return Ok(());
    }

    salvage_tmp_segments(&sdir, &out_m3u8).await;

    state.sync_init_files(ctx, &session_id, &sdir).await;

    for seg in list_media_segments(&sdir).await {
        if state.session_terminated {
            break;
        }
        if !state.uploaded_segments.contains(&seg) {
            state.upload_segment(ctx, &session_id, &sdir, &seg).await;
        }
    }

    if state.session_terminated {
        warn!(
            session_id = %session_id,
            "recording_discarded_session_terminated_on_master"
        );
        if retain_unuploaded_on_terminal(
            ctx,
            &sdir,
            &session_id,
            &state,
            recorded_seconds,
            "session terminated on master with unuploaded segments",
        )
        .await
        {
            return Ok(());
        }
        let _ = tokio::fs::remove_dir_all(&sdir).await;
        return Ok(());
    }

    let m3u8_for_dur = out_m3u8.clone();
    let duration_seconds =
        tokio::task::spawn_blocking(move || measure_hls_duration(&m3u8_for_dur, recorded_seconds))
            .await
            .unwrap_or(recorded_seconds);

    let local_segs = list_media_segments(&sdir).await;
    let unuploaded_segs: Vec<String> = local_segs
        .into_iter()
        .filter(|s| !state.uploaded_segments.contains(s))
        .collect();
    let unuploaded_inits: Vec<String> = list_init_files(&sdir)
        .await
        .into_iter()
        .filter(|n| !state.uploaded_inits.contains_key(n))
        .collect();

    let m3u8_exists = tokio::fs::try_exists(&out_m3u8).await.unwrap_or(false);
    let mut manifest_uploaded = false;
    if unuploaded_segs.is_empty()
        && unuploaded_inits.is_empty()
        && !state.uploaded_segments.is_empty()
        && m3u8_exists
    {
        match upload_manifest_to_master(ctx.client, &session_id, &out_m3u8).await {
            UploadOutcome::Ok => manifest_uploaded = true,
            UploadOutcome::Flood(m_retry) => {
                if m_retry > 0.0 {
                    state.record_flood(m_retry, ctx.flood_gate);
                }
            }
            UploadOutcome::Terminal(_) => {
                state.session_terminated = true;
            }
            UploadOutcome::Fail => {}
        }
    }

    if state.session_terminated {
        warn!(
            session_id = %session_id,
            "recording_discarded_session_terminated_on_master"
        );
        if retain_unuploaded_on_terminal(
            ctx,
            &sdir,
            &session_id,
            &state,
            recorded_seconds,
            "session terminated on master with unuploaded segments",
        )
        .await
        {
            return Ok(());
        }
        let _ = tokio::fs::remove_dir_all(&sdir).await;
        return Ok(());
    }

    let must_retain = !unuploaded_segs.is_empty()
        || !unuploaded_inits.is_empty()
        || (!state.uploaded_segments.is_empty() && m3u8_exists && !manifest_uploaded);

    if must_retain {
        let reason = match (was_cancelled, state.is_flood_paused()) {
            (true, true) => "telegram flood wait (cancelled)",
            (true, false) => "cancelled with unuploaded segments",
            (false, true) => "telegram flood wait",
            (false, false) => "incomplete segment/manifest upload",
        };
        retain_and_report(
            ctx,
            &sdir,
            &session_id,
            &state.uploaded_sizes,
            &state.uploaded_inits,
            duration_seconds,
            state.thumbnail_key.as_deref(),
            &state.media_meta,
            manifest_uploaded,
            unuploaded_segs.len() + unuploaded_inits.len(),
            reason,
        )
        .await;
        return Ok(());
    }

    if state.uploaded_segments.is_empty() || state.total_bytes == 0 {
        warn!(session_id = %session_id, "recording_produced_zero_bytes");
        let err_msg = if was_cancelled {
            "Cancelled before segments captured".to_owned()
        } else {
            let code_str = last_exit_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "unknown".to_owned());
            format!("FFmpeg exited with code {code_str}; 0 segments captured")
        };
        let fail_req = FinishJobRequest {
            session_id: session_id.clone(),
            node_name: ctx.node_name.to_owned(),
            status: "failed",
            error_message: Some(err_msg),
            file_size_bytes: Some(0),
            duration_seconds: Some(duration_seconds),
            resolution: None,
            video_codec: None,
            audio_codec: None,
            storage_key: None,
            thumbnail_key: state.thumbnail_key.clone(),
            format: Some("hls"),
            segment_count: Some(0),
        };
        let _ = ctx
            .client
            .post_json(
                "/api/v1/nodes/finish-job",
                &fail_req,
                Duration::from_secs(15),
            )
            .await;
    } else {
        let ok_req = FinishJobRequest {
            session_id: session_id.clone(),
            node_name: ctx.node_name.to_owned(),
            status: "finished",
            error_message: None,
            file_size_bytes: Some(state.total_bytes),
            duration_seconds: Some(duration_seconds),
            resolution: state.media_meta.resolution.clone(),
            video_codec: state.media_meta.video_codec.clone(),
            audio_codec: state.media_meta.audio_codec.clone(),
            storage_key: Some(format!("{session_id}/index.m3u8")),
            thumbnail_key: state.thumbnail_key.clone(),
            format: Some("hls"),
            segment_count: Some(state.uploaded_segments.len()),
        };
        let finish_resp = ctx
            .client
            .post_json("/api/v1/nodes/finish-job", &ok_req, Duration::from_secs(15))
            .await;
        let finish_ok = matches!(&finish_resp, Ok(resp) if resp.status().is_success());
        if !finish_ok {
            // Master did not confirm finished (409/500/timeout): do not
            // delete scratch. Retain so the sweeper can retry finish-job /
            // quarantine instead of silently losing the tail.
            warn!(
                session_id = %session_id,
                "finish_job_not_confirmed_retaining"
            );
            retain_and_report(
                ctx,
                &sdir,
                &session_id,
                &state.uploaded_sizes,
                &state.uploaded_inits,
                duration_seconds,
                state.thumbnail_key.as_deref(),
                &state.media_meta,
                manifest_uploaded,
                0,
                "finish-job not confirmed by master",
            )
            .await;
            return Ok(());
        }
        info!(
            session_id = %session_id,
            duration = duration_seconds,
            size_bytes = state.total_bytes,
            segments = state.uploaded_segments.len(),
            thumbnail = state.thumbnail_key.is_some(),
            resolution = state.media_meta.resolution.as_deref().unwrap_or(""),
            video_codec = state.media_meta.video_codec.as_deref().unwrap_or(""),
            audio_codec = state.media_meta.audio_codec.as_deref().unwrap_or(""),
            "recording_job_finished"
        );
    }

    let _ = tokio::fs::remove_dir_all(&sdir).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn build_ffmpeg_record_args_differs_correctly_for_flv_vs_hls() {
        let sdir = PathBuf::from("/tmp/sk/session-1");
        let out_m3u8 = sdir.join("index.m3u8");
        let headers = "User-Agent: test\r\nReferer: https://www.tiktok.com/\r\n";

        let flv_args = build_ffmpeg_record_args(
            "https://pull.example.com/live.flv",
            false,
            &sdir,
            &out_m3u8,
            0,
            10,
            "ts",
            headers,
            TIKTOK_REFERER,
        );
        assert!(flv_args.contains(&"-reconnect_at_eof".to_owned()));
        assert!(!flv_args.contains(&"-allowed_extensions".to_owned()));
        assert!(!flv_args.contains(&"-bsf:v".to_owned()));
        assert!(flv_args
            .iter()
            .any(|a| a == "append_list+omit_endlist+independent_segments+temp_file"));

        let hls_args = build_ffmpeg_record_args(
            "https://pull.example.com/live.m3u8",
            true,
            &sdir,
            &out_m3u8,
            5,
            8,
            "ts",
            headers,
            TIKTOK_REFERER,
        );
        assert!(hls_args.contains(&"-allowed_extensions".to_owned()));
        assert!(hls_args.contains(&"-bsf:v".to_owned()));
        assert!(hls_args.contains(&HLS_PTS_REPAIR_BSF.to_owned()));
        assert!(hls_args.iter().any(|a| a.contains("+discont_start")));
        assert!(hls_args.contains(&"8".to_owned()));
        assert!(hls_args.contains(&"5".to_owned()));

        let fmp4_args = build_ffmpeg_record_args(
            "https://pull.example.com/live.flv",
            false,
            &sdir,
            &out_m3u8,
            0,
            10,
            "fmp4",
            headers,
            TIKTOK_REFERER,
        );
        assert!(fmp4_args.contains(&"fmp4".to_owned()));
        assert!(fmp4_args.contains(&"-hls_fmp4_init_filename".to_owned()));
        assert!(fmp4_args.contains(&"init.mp4".to_owned()));
        assert!(fmp4_args.iter().any(|a| a.ends_with("seg_%05d.m4s")));
    }
}
