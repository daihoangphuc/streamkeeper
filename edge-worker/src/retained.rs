//! Zero-copy segment upload, Telegram FloodWait handling, and retained-footage sweeper.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use streamkeeper_transmuxer::sps::StreamMetadata;
use tokio_util::sync::CancellationToken;
use tracing::{error, info, warn};
use uuid::Uuid;

use crate::api_types::FinishJobRequest;
use crate::config::{
    is_safe_id, FLOOD_DEFAULT_PAUSE_SECONDS, FLOOD_MAX_RESPECT_SECONDS, RETAINED_MAX_AGE_SECONDS,
};
use crate::hls::{is_finished_segment, is_init_segment};
use crate::master_client::{MasterClient, MultipartUpload};

/// Outcome of attempting to upload a single `.ts` segment or manifest to Master.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum UploadOutcome {
    Ok,
    Flood(f64),
    /// Permanent session rejection (HTTP 404/409/410: session not found or no longer active).
    /// Retrying would burn bandwidth and Master CPU forever, so stop immediately and reclaim disk.
    Terminal(u16),
    Fail,
}

/// Returns true when Master's HTTP status means the session can never accept uploads again.
#[inline]
pub fn is_terminal_session_status(code: u16) -> bool {
    matches!(code, 404 | 409 | 410)
}

/// Stop a retained flush pass after this many consecutive transient errors (e.g. 502/timeout)
/// instead of hammering Master with hundreds of segments while an upstream outage is active.
const MAX_CONSECUTIVE_TRANSIENT_FAILS: usize = 3;

/// Shared monotonic FloodWait pause gate (sync mutex, never held across `.await`).
#[derive(Debug, Default)]
pub struct FloodGate {
    until: Mutex<Option<Instant>>,
}

impl FloodGate {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a FloodWait pause clamped to [`FLOOD_MAX_RESPECT_SECONDS`].
    pub fn record_flood(&self, retry_after_secs: f64) -> f64 {
        let pause = if retry_after_secs.is_finite() && retry_after_secs > 0.0 {
            retry_after_secs.min(FLOOD_MAX_RESPECT_SECONDS)
        } else {
            0.0
        };
        if pause <= 0.0 {
            return 0.0;
        }
        let target = Instant::now() + Duration::from_secs_f64(pause);
        if let Ok(mut guard) = self.until.lock() {
            let next = match *guard {
                Some(existing) if existing > target => existing,
                _ => target,
            };
            *guard = Some(next);
        }
        pause
    }

    /// Returns true if uploads are currently paused due to an active FloodWait.
    pub fn is_paused(&self) -> bool {
        self.until
            .lock()
            .ok()
            .and_then(|guard| *guard)
            .is_some_and(|deadline| Instant::now() < deadline)
    }
}

/// On-disk atomic marker (`retained.json`) enabling crash-safe sweeper recovery.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetainedMarker {
    pub session_id: String,
    pub node_name: String,
    pub reason: String,
    pub created_at: f64,
    pub duration_seconds: u64,
    pub thumbnail_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_codec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_codec: Option<String>,
    #[serde(default)]
    pub manifest_uploaded: bool,
    #[serde(default)]
    pub segments: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub init_files: BTreeMap<String, u64>,
}

/// Extract Telegram `retry_after` seconds from a Master HTTP 429 JSON response body.
pub fn parse_retry_after_from_body(body: &str, default_pause: f64) -> f64 {
    let mut retry_after = 0.0_f64;
    if let Ok(val) = serde_json::from_str::<Value>(body) {
        if let Some(detail) = val.get("detail").and_then(Value::as_object) {
            if let Some(ra) = detail.get("retry_after") {
                if let Some(f) = ra.as_f64() {
                    if f.is_finite() {
                        retry_after = f;
                    }
                } else if let Some(s) = ra.as_str() {
                    if let Ok(f) = s.trim().parse::<f64>() {
                        if f.is_finite() {
                            retry_after = f;
                        }
                    }
                }
            }
        }
    }
    if retry_after <= 0.0 && default_pause > 0.0 {
        default_pause
    } else {
        retry_after
    }
}

/// Infer upload Content-Type for an HLS media or initialization segment.
fn segment_mime_type(seg_filename: &str) -> &'static str {
    let lower = seg_filename.to_ascii_lowercase();
    if lower.ends_with(".m4s") {
        "video/iso.segment"
    } else if lower.ends_with(".mp4") {
        "video/mp4"
    } else {
        "video/mp2t"
    }
}

/// Stream-upload a single HLS segment (`.ts`, `.m4s`, or `init*.mp4`) to Master `/api/v1/nodes/upload-segment`.
pub async fn post_segment(
    client: &MasterClient,
    session_id: &str,
    seg_path: &Path,
    seg_filename: &str,
) -> UploadOutcome {
    let upload = MultipartUpload {
        path: "/api/v1/nodes/upload-segment",
        text_fields: &[("session_id", session_id), ("filename", seg_filename)],
        file_field: "file",
        filename: seg_filename,
        mime_type: segment_mime_type(seg_filename),
        timeout: Duration::from_secs(60),
    };
    let resp = match client.post_multipart_file(&upload, seg_path).await {
        Ok(r) => r,
        Err(err) => {
            let msg = err.to_string();
            let snippet: String = msg.chars().take(200).collect();
            warn!(
                session_id = session_id,
                seg = seg_filename,
                error = %snippet,
                "upload_segment_request_error"
            );
            return UploadOutcome::Fail;
        }
    };

    let status = resp.status();
    if status.is_success() {
        return UploadOutcome::Ok;
    }

    let code = status.as_u16();
    let body = resp.text().await.unwrap_or_default();
    if code == 429 {
        let retry = parse_retry_after_from_body(&body, FLOOD_DEFAULT_PAUSE_SECONDS);
        return UploadOutcome::Flood(retry);
    }

    let detail: String = body.chars().take(200).collect();
    if is_terminal_session_status(code) {
        warn!(
            session_id = session_id,
            seg = seg_filename,
            status = code,
            detail = %detail,
            "upload_segment_terminal_rejected"
        );
        return UploadOutcome::Terminal(code);
    }

    warn!(
        session_id = session_id,
        seg = seg_filename,
        status = code,
        detail = %detail,
        "upload_segment_rejected"
    );
    UploadOutcome::Fail
}

fn unix_timestamp_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Atomically persist `retained.json` (`retained.json.tmp` -> `rename`).
pub async fn write_retained_marker(sdir: &Path, marker: &RetainedMarker) -> std::io::Result<()> {
    let payload = serde_json::to_vec(marker)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    let tmp = sdir.join("retained.json.tmp");
    let final_path = sdir.join("retained.json");
    tokio::fs::write(&tmp, payload).await?;
    tokio::fs::rename(&tmp, &final_path).await?;
    Ok(())
}

/// Convenience builder + atomic writer for `retained.json`.
#[allow(clippy::too_many_arguments)]
pub async fn save_retained_state(
    sdir: &Path,
    session_id: &str,
    node_name: &str,
    uploaded: &BTreeMap<String, u64>,
    duration_seconds: u64,
    thumbnail_key: Option<&str>,
    media_meta: Option<&StreamMetadata>,
    reason: &str,
    manifest_uploaded: bool,
    created_at_override: Option<f64>,
) -> std::io::Result<()> {
    let marker = RetainedMarker {
        session_id: session_id.to_owned(),
        node_name: node_name.to_owned(),
        reason: reason.to_owned(),
        created_at: created_at_override.unwrap_or_else(unix_timestamp_secs),
        duration_seconds,
        thumbnail_key: thumbnail_key.map(str::to_owned),
        resolution: media_meta.and_then(|m| m.resolution.clone()),
        video_codec: media_meta.and_then(|m| m.video_codec.clone()),
        audio_codec: media_meta.and_then(|m| m.audio_codec.clone()),
        manifest_uploaded,
        segments: uploaded.clone(),
        init_files: BTreeMap::new(),
    };
    write_retained_marker(sdir, &marker).await
}

/// Convenience builder + atomic writer for `retained.json` including uploaded CMAF `init*.mp4` files.
#[allow(clippy::too_many_arguments)]
pub async fn save_retained_state_with_inits(
    sdir: &Path,
    session_id: &str,
    node_name: &str,
    uploaded: &BTreeMap<String, u64>,
    uploaded_inits: &BTreeMap<String, u64>,
    duration_seconds: u64,
    thumbnail_key: Option<&str>,
    media_meta: Option<&StreamMetadata>,
    reason: &str,
    manifest_uploaded: bool,
    created_at_override: Option<f64>,
) -> std::io::Result<()> {
    let marker = RetainedMarker {
        session_id: session_id.to_owned(),
        node_name: node_name.to_owned(),
        reason: reason.to_owned(),
        created_at: created_at_override.unwrap_or_else(unix_timestamp_secs),
        duration_seconds,
        thumbnail_key: thumbnail_key.map(str::to_owned),
        resolution: media_meta.and_then(|m| m.resolution.clone()),
        video_codec: media_meta.and_then(|m| m.video_codec.clone()),
        audio_codec: media_meta.and_then(|m| m.audio_codec.clone()),
        manifest_uploaded,
        segments: uploaded.clone(),
        init_files: uploaded_inits.clone(),
    };
    write_retained_marker(sdir, &marker).await
}

/// Load and validate `retained.json` from a scratch session directory.
pub async fn load_retained_marker(sdir: &Path) -> Option<RetainedMarker> {
    let path = sdir.join("retained.json");
    let bytes = tokio::fs::read(&path).await.ok()?;
    let marker: RetainedMarker = serde_json::from_slice(&bytes).ok()?;
    if !is_safe_id(&marker.session_id) {
        return None;
    }
    Uuid::parse_str(&marker.session_id).ok()?;
    Some(marker)
}

/// List sorted finished HLS media segment filenames (`.ts` or `.m4s`) inside `sdir`.
pub async fn list_media_segments(sdir: &Path) -> Vec<String> {
    let mut entries = match tokio::fs::read_dir(sdir).await {
        Ok(rd) => rd,
        Err(_) => return Vec::new(),
    };
    let mut names = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_finished_segment(&name) {
            names.push(name);
        }
    }
    names.sort();
    names
}

/// Backward-compatible alias listing sorted finished HLS segments (`.ts` and `.m4s`) inside `sdir`.
pub async fn list_ts_files(sdir: &Path) -> Vec<String> {
    list_media_segments(sdir).await
}

/// List sorted CMAF/fMP4 initialization segments (`init.mp4`, `init_NNNNN.mp4`) inside `sdir`.
pub async fn list_init_files(sdir: &Path) -> Vec<String> {
    let mut entries = match tokio::fs::read_dir(sdir).await {
        Ok(rd) => rd,
        Err(_) => return Vec::new(),
    };
    let mut names = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_init_segment(&name) {
            names.push(name);
        }
    }
    names.sort();
    names
}

/// Outcome of one retained flush pass.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum FlushOutcome {
    /// Fully flushed; the directory is safe to delete.
    Done,
    /// Transient failure / FloodWait; retry after the given seconds.
    Retry(f64),
    /// Master permanently rejected the session (ownership lost, terminal
    /// state, manifest missing). The local tail may be the only copy of
    /// that footage, so quarantine the directory for manual recovery
    /// instead of deleting it.
    Quarantine,
}

/// Session IDs with a retained marker under `scratch_dir` (for heartbeat).
/// Quarantined directories are excluded: master has already rejected them.
pub async fn retained_session_ids(scratch_dir: &Path) -> Vec<String> {
    let mut ids = Vec::new();
    let Ok(mut rd) = tokio::fs::read_dir(scratch_dir).await else {
        return ids;
    };
    while let Ok(Some(entry)) = rd.next_entry().await {
        if !entry.file_type().await.is_ok_and(|ft| ft.is_dir()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.contains(".quarantine") {
            continue;
        }
        if let Some(marker) = load_retained_marker(&entry.path()).await {
            ids.push(marker.session_id);
        }
    }
    ids.sort();
    ids.dedup();
    ids
}

/// Rename a retained directory aside (`<name>.quarantine-<unix_secs>`)
/// instead of deleting footage master no longer accepts. Returns false if
/// the rename failed (caller leaves the directory in place).
pub async fn quarantine_retained_dir(sdir: &Path) -> bool {
    let Some(file_name) = sdir.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let Some(parent) = sdir.parent() else {
        return false;
    };
    let stamp = unix_timestamp_secs() as u64;
    for attempt in 0..100u32 {
        let suffix = if attempt == 0 {
            format!(".quarantine-{stamp}")
        } else {
            format!(".quarantine-{stamp}-{attempt}")
        };
        let dest = parent.join(format!("{file_name}{suffix}"));
        if tokio::fs::try_exists(&dest).await.unwrap_or(false) {
            continue;
        }
        match tokio::fs::rename(sdir, &dest).await {
            Ok(()) => {
                warn!(
                    from = %sdir.display(),
                    to = %dest.display(),
                    "retained_session_quarantined"
                );
                return true;
            }
            Err(err) => {
                warn!(
                    dir = %sdir.display(),
                    error = %err,
                    "retained_quarantine_rename_failed"
                );
                return false;
            }
        }
    }
    false
}

/// Flush one retained session directory: upload remaining `init*.mp4` + `.ts`/`.m4s` segments,
/// `index.m3u8`, and `finish-job`.
///
/// Returns a [`FlushOutcome`]: delete only on `Done`, quarantine on
/// permanent rejection so the local tail is never silently destroyed.
pub async fn flush_retained_dir(
    client: &MasterClient,
    node_name: &str,
    sdir: &Path,
) -> FlushOutcome {
    let Some(mut marker) = load_retained_marker(sdir).await else {
        return FlushOutcome::Retry(0.0);
    };
    let session_id = marker.session_id.clone();
    let original_created_at = marker.created_at;

    let local_inits = list_init_files(sdir).await;
    let mut consecutive_fails: usize = 0;
    for init_name in &local_inits {
        if marker.init_files.contains_key(init_name) {
            continue;
        }
        let init_path = sdir.join(init_name);
        let Ok(meta) = tokio::fs::metadata(&init_path).await else {
            continue;
        };
        let init_size = meta.len();
        match post_segment(client, &session_id, &init_path, init_name).await {
            UploadOutcome::Ok => {
                consecutive_fails = 0;
                marker.init_files.insert(init_name.clone(), init_size);
                marker.node_name = node_name.to_owned();
                marker.created_at = original_created_at;
                if let Err(err) = write_retained_marker(sdir, &marker).await {
                    warn!(session_id = %session_id, error = %err, "retained_marker_update_failed");
                }
            }
            UploadOutcome::Flood(retry_after) => {
                return FlushOutcome::Retry(retry_after);
            }
            UploadOutcome::Terminal(code) => {
                warn!(
                    session_id = %session_id,
                    status = code,
                    "retained_session_permanently_rejected_quarantining"
                );
                return FlushOutcome::Quarantine;
            }
            UploadOutcome::Fail => {
                consecutive_fails += 1;
                if consecutive_fails >= MAX_CONSECUTIVE_TRANSIENT_FAILS {
                    warn!(
                        session_id = %session_id,
                        consecutive_fails = consecutive_fails,
                        "retained_flush_paused_after_consecutive_failures"
                    );
                    return FlushOutcome::Retry(0.0);
                }
            }
        }
    }
    if local_inits
        .iter()
        .any(|n| !marker.init_files.contains_key(n))
    {
        return FlushOutcome::Retry(0.0);
    }

    let local_segs = list_media_segments(sdir).await;
    for seg in &local_segs {
        if marker.segments.contains_key(seg) {
            continue;
        }
        let seg_path = sdir.join(seg);
        let Ok(meta) = tokio::fs::metadata(&seg_path).await else {
            continue;
        };
        let seg_size = meta.len();

        match post_segment(client, &session_id, &seg_path, seg).await {
            UploadOutcome::Ok => {
                consecutive_fails = 0;
                marker.segments.insert(seg.clone(), seg_size);
                let _ = tokio::fs::remove_file(&seg_path).await;
                marker.node_name = node_name.to_owned();
                marker.created_at = original_created_at;
                if let Err(err) = write_retained_marker(sdir, &marker).await {
                    warn!(session_id = %session_id, error = %err, "retained_marker_update_failed");
                }
            }
            UploadOutcome::Flood(retry_after) => {
                return FlushOutcome::Retry(retry_after);
            }
            UploadOutcome::Terminal(code) => {
                warn!(
                    session_id = %session_id,
                    status = code,
                    unuploaded_segments = local_segs.iter().filter(|s| !marker.segments.contains_key(*s)).count(),
                    "retained_session_permanently_rejected_quarantining"
                );
                return FlushOutcome::Quarantine;
            }
            UploadOutcome::Fail => {
                consecutive_fails += 1;
                if consecutive_fails >= MAX_CONSECUTIVE_TRANSIENT_FAILS {
                    warn!(
                        session_id = %session_id,
                        consecutive_fails = consecutive_fails,
                        "retained_flush_paused_after_consecutive_failures"
                    );
                    return FlushOutcome::Retry(0.0);
                }
            }
        }
    }

    if local_segs.iter().any(|s| !marker.segments.contains_key(s)) {
        return FlushOutcome::Retry(0.0);
    }

    let playlist = sdir.join("index.m3u8");
    if !marker.manifest_uploaded {
        if !tokio::fs::try_exists(&playlist).await.unwrap_or(false) {
            error!(session_id = %session_id, "retained_manifest_missing");
            let fail_req = FinishJobRequest {
                session_id: session_id.clone(),
                node_name: node_name.to_owned(),
                status: "failed",
                error_message: Some(
                    "retained flush aborted: index.m3u8 missing on node scratch".to_owned(),
                ),
                file_size_bytes: None,
                duration_seconds: None,
                resolution: None,
                video_codec: None,
                audio_codec: None,
                storage_key: None,
                thumbnail_key: None,
                format: None,
                segment_count: None,
            };
            let _ = client
                .post_json(
                    "/api/v1/nodes/finish-job",
                    &fail_req,
                    Duration::from_secs(30),
                )
                .await;
            return FlushOutcome::Quarantine;
        }

        let manifest_content = match tokio::fs::read_to_string(&playlist).await {
            Ok(content) => content,
            Err(err) => {
                warn!(session_id = %session_id, error = %err, "retained_manifest_error");
                return FlushOutcome::Retry(0.0);
            }
        };

        let form = [
            ("session_id", session_id.as_str()),
            ("manifest_content", manifest_content.as_str()),
        ];
        let resp = match client
            .post_form(
                "/api/v1/nodes/upload-manifest",
                &form,
                Duration::from_secs(60),
            )
            .await
        {
            Ok(r) => r,
            Err(err) => {
                let snippet: String = err.to_string().chars().take(200).collect();
                warn!(session_id = %session_id, error = %snippet, "retained_manifest_error");
                return FlushOutcome::Retry(0.0);
            }
        };

        let status = resp.status();
        let code = status.as_u16();
        let body = resp.text().await.unwrap_or_default();
        if code == 429 {
            return FlushOutcome::Retry(parse_retry_after_from_body(&body, 0.0));
        }
        if !status.is_success() {
            let detail: String = body.chars().take(200).collect();
            if is_terminal_session_status(code) {
                warn!(
                    session_id = %session_id,
                    status = code,
                    detail = %detail,
                    "retained_manifest_permanently_rejected_quarantining"
                );
                return FlushOutcome::Quarantine;
            }
            warn!(
                session_id = %session_id,
                status = code,
                detail = %detail,
                "retained_manifest_rejected"
            );
            return FlushOutcome::Retry(0.0);
        }

        marker.manifest_uploaded = true;
        marker.node_name = node_name.to_owned();
        marker.created_at = original_created_at;
        let _ = write_retained_marker(sdir, &marker).await;
    }

    let total_bytes: u64 = marker.segments.values().copied().sum::<u64>()
        + marker.init_files.values().copied().sum::<u64>();
    let finish_req = FinishJobRequest {
        session_id: session_id.clone(),
        node_name: node_name.to_owned(),
        status: "finished",
        error_message: None,
        file_size_bytes: Some(total_bytes),
        duration_seconds: Some(marker.duration_seconds),
        resolution: marker.resolution.clone(),
        video_codec: marker.video_codec.clone(),
        audio_codec: marker.audio_codec.clone(),
        storage_key: Some(format!("{session_id}/index.m3u8")),
        thumbnail_key: marker.thumbnail_key.clone(),
        format: Some("hls"),
        segment_count: Some(marker.segments.len()),
    };

    let resp = match client
        .post_json(
            "/api/v1/nodes/finish-job",
            &finish_req,
            Duration::from_secs(30),
        )
        .await
    {
        Ok(r) => r,
        Err(_) => return FlushOutcome::Retry(0.0),
    };

    let status = resp.status();
    let code = status.as_u16();
    let body = resp.text().await.unwrap_or_default();
    if code == 429 {
        return FlushOutcome::Retry(parse_retry_after_from_body(&body, 0.0));
    }
    if status.is_success() {
        info!(
            session_id = %session_id,
            segments = marker.segments.len(),
            size_bytes = total_bytes,
            "retained_session_flushed"
        );
        return FlushOutcome::Done;
    }

    let detail: String = body.chars().take(200).collect();
    if is_terminal_session_status(code) {
        warn!(
            session_id = %session_id,
            status = code,
            detail = %detail,
            "retained_finish_job_permanently_rejected_quarantining"
        );
        return FlushOutcome::Quarantine;
    }
    warn!(
        session_id = %session_id,
        status = code,
        detail = %detail,
        "retained_finish_job_rejected"
    );
    FlushOutcome::Retry(0.0)
}

/// Maximum age for orphaned `export-*` scratch directories before automatic reclaim (2 hours).
const ORPHAN_EXPORT_MAX_AGE_SECS: u64 = 2 * 3600;

/// Run a single sweep pass across `scratch_dir` to recover or expire retained directories.
pub async fn sweep_retained_once(
    client: &MasterClient,
    node_name: &str,
    scratch_dir: &Path,
    flood_gate: &FloodGate,
) {
    let empty = HashSet::new();
    sweep_retained_once_excluding(client, node_name, scratch_dir, flood_gate, &empty).await;
}

/// Run a single sweep pass skipping currently active job IDs and reclaiming orphaned `export-*` dirs.
pub async fn sweep_retained_once_excluding(
    client: &MasterClient,
    node_name: &str,
    scratch_dir: &Path,
    flood_gate: &FloodGate,
    active_ids: &HashSet<String>,
) {
    let mut rd = match tokio::fs::read_dir(scratch_dir).await {
        Ok(rd) => rd,
        Err(_) => return,
    };

    let mut subdirs: Vec<PathBuf> = Vec::new();
    while let Ok(Some(entry)) = rd.next_entry().await {
        if entry.file_type().await.is_ok_and(|ft| ft.is_dir()) {
            subdirs.push(entry.path());
        }
    }
    subdirs.sort();

    // Always reclaim stale orphaned `export-*` directories (even while FloodWait pauses uploads).
    let now_sys = SystemTime::now();
    for sdir in &subdirs {
        let Some(dir_name) = sdir.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !dir_name.starts_with("export-") || active_ids.contains(dir_name) {
            continue;
        }
        if let Ok(meta) = tokio::fs::metadata(sdir).await {
            if let Ok(mtime) = meta.modified() {
                if let Ok(elapsed) = now_sys.duration_since(mtime) {
                    if elapsed.as_secs() > ORPHAN_EXPORT_MAX_AGE_SECS {
                        warn!(
                            dir = dir_name,
                            age_secs = elapsed.as_secs(),
                            "orphaned_export_scratch_reclaimed"
                        );
                        let _ = tokio::fs::remove_dir_all(sdir).await;
                    }
                }
            }
        }
    }

    if flood_gate.is_paused() {
        return;
    }

    for sdir in subdirs {
        let dir_name = sdir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        if dir_name.contains(".quarantine") {
            // Quarantined footage is kept for manual recovery, bounded by
            // the same max age as retained dirs so disk cannot leak forever.
            if let Some(marker) = load_retained_marker(&sdir).await {
                let age = (unix_timestamp_secs() - marker.created_at).max(0.0);
                if age > RETAINED_MAX_AGE_SECONDS {
                    warn!(
                        session_id = %marker.session_id,
                        "retained_quarantine_expired_reclaiming"
                    );
                    let _ = tokio::fs::remove_dir_all(&sdir).await;
                }
            }
            continue;
        }
        let Some(marker) = load_retained_marker(&sdir).await else {
            continue;
        };
        if active_ids.contains(&marker.session_id) {
            continue;
        }

        let age = (unix_timestamp_secs() - marker.created_at).max(0.0);
        if age > RETAINED_MAX_AGE_SECONDS {
            error!(
                session_id = %marker.session_id,
                age_hours = ((age / 3600.0) * 10.0).round() / 10.0,
                reason = "older than 24h without successful flush; disk reclaim",
                "retained_session_abandoned"
            );
            let _ = tokio::fs::remove_dir_all(&sdir).await;
            continue;
        }

        match flush_retained_dir(client, node_name, &sdir).await {
            FlushOutcome::Done => {
                let _ = tokio::fs::remove_dir_all(&sdir).await;
            }
            FlushOutcome::Quarantine => {
                // Ownership lost / terminal rejection: never delete the
                // only local copy of the tail on master's word alone.
                let _ = quarantine_retained_dir(&sdir).await;
            }
            FlushOutcome::Retry(retry_after) if retry_after > 0.0 => {
                let pause = flood_gate.record_flood(retry_after);
                warn!(
                    session_id = %marker.session_id,
                    pause_seconds = (pause * 10.0).round() / 10.0,
                    "retained_flush_paused_flood"
                );
                break;
            }
            FlushOutcome::Retry(_) => {}
        }
    }
}

/// Periodic sweeper loop recovering retained footage once FloodWait lifts.
pub async fn retained_sweeper_loop(
    client: &MasterClient,
    node_name: &str,
    scratch_dir: &Path,
    flood_gate: &FloodGate,
    active_ids: Arc<Mutex<HashSet<String>>>,
    interval: Duration,
    cancel: CancellationToken,
) {
    loop {
        tokio::select! {
            () = cancel.cancelled() => break,
            () = tokio::time::sleep(interval) => {
                let snapshot = active_ids
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_default();
                sweep_retained_once_excluding(
                    client,
                    node_name,
                    scratch_dir,
                    flood_gate,
                    &snapshot,
                )
                .await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_retry_after_handles_valid_and_fallback() {
        let body = r#"{"detail":{"status":"flood_wait","retry_after":45}}"#;
        assert!((parse_retry_after_from_body(body, 300.0) - 45.0).abs() < 1e-6);

        let missing = r#"{"detail":"Rate limited"}"#;
        assert!((parse_retry_after_from_body(missing, 300.0) - 300.0).abs() < 1e-6);
        assert!((parse_retry_after_from_body("not-json", 0.0) - 0.0).abs() < 1e-6);
    }

    #[tokio::test]
    async fn retained_marker_atomic_roundtrip_and_uuid_validation() {
        let dir = tempfile::tempdir().expect("tempdir");
        let valid_sid = Uuid::new_v4().to_string();
        let mut uploaded = BTreeMap::new();
        uploaded.insert("seg_00000.ts".to_owned(), 1880);

        let media_meta = StreamMetadata {
            resolution: Some("1080x1920".to_owned()),
            video_codec: Some("h264".to_owned()),
            audio_codec: Some("aac".to_owned()),
        };

        save_retained_state(
            dir.path(),
            &valid_sid,
            "edge-test-01",
            &uploaded,
            120,
            Some(&format!("{valid_sid}/thumb.jpg")),
            Some(&media_meta),
            "telegram flood wait",
            false,
            Some(1_700_000_000.0),
        )
        .await
        .expect("save marker");

        let loaded = load_retained_marker(dir.path()).await.expect("load marker");
        assert_eq!(loaded.session_id, valid_sid);
        assert_eq!(loaded.duration_seconds, 120);
        assert_eq!(loaded.segments.get("seg_00000.ts"), Some(&1880));
        assert_eq!(loaded.resolution.as_deref(), Some("1080x1920"));
        assert_eq!(loaded.video_codec.as_deref(), Some("h264"));
        assert_eq!(loaded.audio_codec.as_deref(), Some("aac"));
        assert!(!dir.path().join("retained.json.tmp").exists());

        // Legacy retained.json without codec/resolution fields still deserializes cleanly
        let legacy_json = serde_json::json!({
            "session_id": valid_sid,
            "node_name": "edge-test-01",
            "reason": "legacy flood",
            "created_at": 1_700_000_000.0,
            "duration_seconds": 60,
            "thumbnail_key": null,
            "manifest_uploaded": false,
            "segments": { "seg_00000.ts": 1880 }
        });
        tokio::fs::write(
            dir.path().join("retained.json"),
            serde_json::to_vec(&legacy_json).expect("legacy json"),
        )
        .await
        .expect("write legacy");
        let legacy_loaded = load_retained_marker(dir.path())
            .await
            .expect("load legacy marker");
        assert_eq!(legacy_loaded.resolution, None);
        assert_eq!(legacy_loaded.video_codec, None);
        assert_eq!(legacy_loaded.audio_codec, None);

        // Reject non-UUID session_id
        let bad_marker = RetainedMarker {
            session_id: "../escape".to_owned(),
            ..loaded
        };
        write_retained_marker(dir.path(), &bad_marker)
            .await
            .expect("write bad");
        assert!(load_retained_marker(dir.path()).await.is_none());
    }

    #[tokio::test]
    async fn retained_ids_scan_and_quarantine_preserves_footage() {
        let scratch = tempfile::tempdir().expect("scratch");
        let sid = Uuid::new_v4().to_string();
        let sdir = scratch.path().join(&sid);
        tokio::fs::create_dir_all(&sdir).await.expect("mkdir");
        tokio::fs::write(sdir.join("seg_00000.ts"), b"footage")
            .await
            .expect("segment");
        save_retained_state(
            &sdir,
            &sid,
            "edge-test-01",
            &BTreeMap::new(),
            60,
            None,
            None,
            "flood wait",
            false,
            None,
        )
        .await
        .expect("marker");

        assert_eq!(
            retained_session_ids(scratch.path()).await,
            vec![sid.clone()]
        );

        assert!(quarantine_retained_dir(&sdir).await);
        assert!(!sdir.exists());
        // Quarantined dirs are no longer reported as retained, but the
        // footage itself survives for manual recovery.
        assert!(retained_session_ids(scratch.path()).await.is_empty());
        let mut found_segment = false;
        let mut rd = tokio::fs::read_dir(scratch.path())
            .await
            .expect("read scratch");
        while let Some(entry) = rd.next_entry().await.expect("entry") {
            if entry.file_name().to_string_lossy().contains(".quarantine")
                && entry.path().join("seg_00000.ts").exists()
            {
                found_segment = true;
            }
        }
        assert!(found_segment);
    }
}
