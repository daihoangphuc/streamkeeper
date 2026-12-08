//! Distributed FFmpeg MP4 remuxing runner for Edge Worker.
//!
//! Security & reliability highlights:
//! - Strict `job_id` validation (`^[A-Za-z0-9_-]{1,64}$`) prevents path traversal.
//! - `x-node-auth` is attached to FFmpeg `-headers` ONLY when `playlist_url` strictly
//!   matches Master's origin (scheme + host + effective port) with no embedded userinfo.
//! - FFmpeg stderr is redirected to `ffmpeg_export.log` (eliminating 64 KiB PIPE deadlock).
//! - Final MP4 (up to 1 GiB) is streamed zero-copy via `ReaderStream`.

use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use tokio::fs::File;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio_util::io::ReaderStream;
use tokio_util::sync::CancellationToken;
use tracing::{debug, error, info, warn};
use url::Url;

use crate::api_types::{
    CompleteExportJobRequest, ExportFailRequest, ExportJobInfo, ExportProgressRequest,
};
use crate::config::{is_safe_id, is_safe_public_url, redact_url_for_log, EXPORT_USER_AGENT};
use crate::error::{EdgeError, Result};
use crate::master_client::{MasterClient, MultipartUpload};

const DIRECT_PUT_BUFFER_BYTES: usize = 64 * 1024;

/// Strictly validate a direct-to-R2 presigned PUT URL (HTTPS only, public host, no userinfo).
pub fn is_valid_direct_upload_url(raw_url: &str) -> bool {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    is_safe_public_url(trimmed, false)
}

/// Zero-copy stream the completed MP4 directly to Cloudflare R2 via presigned PUT
/// using a dedicated unauthenticated client (NEVER attaches `x-node-auth`).
async fn try_direct_r2_upload(
    put_url: &str,
    out_mp4: &Path,
    file_size: u64,
) -> std::result::Result<(), String> {
    if !is_valid_direct_upload_url(put_url) {
        return Err("rejected unsafe direct_upload_url".to_owned());
    }
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|err| format!("build direct PUT client: {err}"))?;
    let file = File::open(out_mp4)
        .await
        .map_err(|err| format!("open mp4 for direct PUT: {err}"))?;
    let stream = ReaderStream::with_capacity(file, DIRECT_PUT_BUFFER_BYTES);
    let body = reqwest::Body::wrap_stream(stream);
    let resp = http
        .put(put_url)
        .header(reqwest::header::CONTENT_LENGTH, file_size)
        .header(reqwest::header::CONTENT_TYPE, "video/mp4")
        .body(body)
        .send()
        .await
        .map_err(|err| format!("direct PUT network error: {err}"))?;
    if !resp.status().is_success() {
        return Err(format!("direct PUT HTTP {}", resp.status().as_u16()));
    }
    Ok(())
}

/// Only attach `x-node-auth` when `playlist_url` targets the trusted Master origin.
pub fn should_attach_node_auth(playlist_url: &str, master_url: &str) -> bool {
    let (Ok(p_play), Ok(p_master)) = (Url::parse(playlist_url), Url::parse(master_url)) else {
        return false;
    };
    if !matches!(p_play.scheme(), "http" | "https") {
        return false;
    }
    if !p_play.username().is_empty() || p_play.password().is_some() {
        return false;
    }
    if !p_play.has_host() || !p_master.has_host() {
        return false;
    }
    p_play.origin() == p_master.origin()
}

/// Gracefully terminate a child FFmpeg process (SIGTERM on Unix with fallback to SIGKILL).
pub async fn terminate_child(child: &mut Child, wait_timeout: Duration) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }

    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // Send POSIX SIGTERM safely without `unsafe` libc calls.
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
        if matches!(
            tokio::time::timeout(wait_timeout, child.wait()).await,
            Ok(Ok(_))
        ) {
            return;
        }
    }

    #[cfg(not(unix))]
    let _ = wait_timeout;

    let _ = child.kill().await;
    let _ = child.wait().await;
}

/// Build the playlist URL from Master's relative or absolute `playlist_url`.
pub fn resolve_export_playlist_url(raw_playlist: &str, master_url: &str) -> String {
    let mut path = raw_playlist.trim().to_owned();
    if path.starts_with("/media/") {
        path = format!("/api/v1{path}");
    }
    if path.starts_with('/') {
        format!("{}{}", master_url.trim_end_matches('/'), path)
    } else {
        path
    }
}

async fn run_ffmpeg_remux(
    args: &[String],
    client: &MasterClient,
    job_id: &str,
    log_path: &Path,
    cancel: &CancellationToken,
) -> Option<i32> {
    let log_file = match tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
        .await
    {
        Ok(f) => f.into_std().await,
        Err(err) => {
            warn!(job_id = job_id, error = %err, "export_open_log_failed");
            return None;
        }
    };

    let mut child = match Command::new("ffmpeg")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log_file))
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(err) => {
            warn!(job_id = job_id, error = %err, "export_ffmpeg_spawn_failed");
            return None;
        }
    };

    let Some(stdout) = child.stdout.take() else {
        terminate_child(&mut child, Duration::from_secs(5)).await;
        return None;
    };

    let mut reader = BufReader::new(stdout).lines();
    let mut last_report: Option<Instant> = None;

    loop {
        tokio::select! {
            () = cancel.cancelled() => {
                terminate_child(&mut child, Duration::from_secs(5)).await;
                return None;
            }
            line_res = reader.next_line() => {
                match line_res {
                    Ok(Some(raw_line)) => {
                        let line = raw_line.trim();
                        let Some(val) = line.strip_prefix("out_time_ms=") else {
                            continue;
                        };
                        let val = val.trim();
                        if val == "N/A" {
                            continue;
                        }
                        if let Ok(us) = val.parse::<f64>() {
                            if us.is_finite() && us >= 0.0 {
                                let should_send = last_report
                                    .is_none_or(|prev| prev.elapsed() >= Duration::from_millis(1500));
                                if should_send {
                                    last_report = Some(Instant::now());
                                    let req = ExportProgressRequest {
                                        job_id: job_id.to_owned(),
                                        percent: None,
                                        out_time_seconds: Some(us / 1_000_000.0),
                                        phase: "remuxing",
                                    };
                                    tokio::select! {
                                        () = cancel.cancelled() => {
                                            terminate_child(&mut child, Duration::from_secs(5)).await;
                                            return None;
                                        }
                                        res = client.post_json(
                                            "/api/v1/nodes/report-export-progress",
                                            &req,
                                            Duration::from_secs(3),
                                        ) => {
                                            if let Err(err) = res {
                                                debug!(
                                                    job_id = job_id,
                                                    error = %err,
                                                    "edge.export_progress_report_failed"
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(err) => {
                        debug!(job_id = job_id, error = %err, "export_stdout_read_error");
                        break;
                    }
                }
            }
        }
    }

    child.wait().await.ok().and_then(|s| s.code())
}

/// Execute one distributed MP4 remuxing job on this edge worker node.
pub async fn run_export_job(
    client: &MasterClient,
    scratch_dir: &Path,
    job_data: ExportJobInfo,
    cancel: CancellationToken,
) -> Result<()> {
    let job_id = job_data.job_id.trim().to_owned();
    if !is_safe_id(&job_id) {
        let preview: String = job_id.chars().take(64).collect();
        warn!(job_id = %preview, "rejected_invalid_export_job_id");
        return Err(EdgeError::InvalidIdentifier {
            kind: "export_job_id",
            value: preview,
        });
    }

    let playlist_url = resolve_export_playlist_url(&job_data.playlist_url, client.base_url());
    let matches_master = should_attach_node_auth(&playlist_url, client.base_url());
    if !matches_master && !is_safe_public_url(&playlist_url, false) {
        warn!(
            job_id = %job_id,
            playlist_url = %redact_url_for_log(&playlist_url),
            "rejected_unsafe_export_playlist_url"
        );
        return Err(EdgeError::Ffmpeg(
            "unsafe export playlist_url rejected".to_owned(),
        ));
    }
    info!(
        job_id = %job_id,
        playlist_url = %redact_url_for_log(&playlist_url),
        "starting_distributed_export_job"
    );

    let edir = scratch_dir.join(format!("export-{job_id}"));
    if let Err(source) = tokio::fs::create_dir_all(&edir).await {
        return Err(EdgeError::Io {
            context: "create_export_scratch_dir",
            source,
        });
    }

    let out_mp4 = edir.join(format!("recording-{job_id}.mp4"));
    let log_path = edir.join("ffmpeg_export.log");

    let result: Result<()> = async {
        let start_prog = ExportProgressRequest {
            job_id: job_id.clone(),
            percent: Some(5.0),
            out_time_seconds: None,
            phase: "remuxing",
        };
        let _ = client
            .post_json(
                "/api/v1/nodes/report-export-progress",
                &start_prog,
                Duration::from_secs(15),
            )
            .await;

        let token = client.current_token();
        let token_safe = !token.is_empty()
            && !token
                .bytes()
                .any(|b| b == b'\r' || b == b'\n' || b == b'\0');
        let headers_str = if token_safe && matches_master {
            format!("x-node-auth: {token}\r\n")
        } else {
            String::new()
        };

        let mut base_args: Vec<String> = vec![
            "-y".into(),
            "-nostdin".into(),
            "-hide_banner".into(),
            "-loglevel".into(),
            "warning".into(),
            "-progress".into(),
            "pipe:1".into(),
            "-nostats".into(),
            "-allowed_extensions".into(),
            "ts,m3u8,m4s,mp4".into(),
            "-protocol_whitelist".into(),
            "http,https,tcp,tls,crypto".into(),
            "-user_agent".into(),
            EXPORT_USER_AGENT.into(),
        ];
        if !headers_str.is_empty() {
            base_args.push("-headers".into());
            base_args.push(headers_str);
        }

        let out_mp4_str = out_mp4.to_string_lossy().into_owned();

        let mut copy_args = base_args.clone();
        copy_args.extend([
            "-i".into(),
            playlist_url.clone(),
            "-c:v".into(),
            "copy".into(),
            "-c:a".into(),
            "copy".into(),
            "-bsf:a".into(),
            "aac_adtstoasc".into(),
            "-movflags".into(),
            "+faststart".into(),
            "-threads".into(),
            "0".into(),
            "-max_muxing_queue_size".into(),
            "4096".into(),
            "-f".into(),
            "mp4".into(),
            out_mp4_str.clone(),
        ]);

        let mut rc = run_ffmpeg_remux(&copy_args, client, &job_id, &log_path, &cancel).await;

        let exists_after_copy = tokio::fs::try_exists(&out_mp4).await.unwrap_or(false);
        if rc != Some(0) || !exists_after_copy {
            if cancel.is_cancelled() {
                return Err(EdgeError::Ffmpeg("export cancelled".to_owned()));
            }
            let mut fallback_args = base_args;
            fallback_args.extend([
                "-i".into(),
                playlist_url,
                "-c:v".into(),
                "copy".into(),
                "-c:a".into(),
                "aac".into(),
                "-b:a".into(),
                "128k".into(),
                "-movflags".into(),
                "+faststart".into(),
                "-threads".into(),
                "0".into(),
                "-f".into(),
                "mp4".into(),
                out_mp4_str,
            ]);
            rc = run_ffmpeg_remux(&fallback_args, client, &job_id, &log_path, &cancel).await;
        }

        let exists_final = tokio::fs::try_exists(&out_mp4).await.unwrap_or(false);
        if rc != Some(0) || !exists_final {
            return Err(EdgeError::Ffmpeg(format!(
                "FFmpeg export exited with code {rc:?}"
            )));
        }

        let file_size = tokio::fs::metadata(&out_mp4)
            .await
            .map_err(|source| EdgeError::Io {
                context: "stat_export_mp4",
                source,
            })?
            .len();

        let upload_prog = ExportProgressRequest {
            job_id: job_id.clone(),
            percent: Some(95.0),
            out_time_seconds: None,
            phase: "uploading",
        };
        let _ = client
            .post_json(
                "/api/v1/nodes/report-export-progress",
                &upload_prog,
                Duration::from_secs(15),
            )
            .await;

        let mut uploaded_direct = false;
        if let (Some(put_url), Some(put_key)) = (
            job_data.direct_upload_url.as_deref(),
            job_data.direct_upload_key.as_deref(),
        ) {
            info!(
                job_id = %job_id,
                size_bytes = file_size,
                storage_key = %put_key,
                "uploading_exported_mp4_direct_to_r2"
            );
            match try_direct_r2_upload(put_url, &out_mp4, file_size).await {
                Ok(()) => {
                    let complete_req = CompleteExportJobRequest {
                        job_id: job_id.clone(),
                        storage_key: put_key.to_owned(),
                        size_bytes: file_size,
                    };
                    match client
                        .post_json(
                            "/api/v1/nodes/complete-export-job",
                            &complete_req,
                            Duration::from_secs(30),
                        )
                        .await
                    {
                        Ok(res) if res.status().is_success() => {
                            uploaded_direct = true;
                            info!(
                                job_id = %job_id,
                                storage_key = %put_key,
                                "distributed_export_direct_r2_completed"
                            );
                        }
                        Ok(res) => {
                            warn!(
                                job_id = %job_id,
                                status = res.status().as_u16(),
                                "direct_r2_complete_rejected_falling_back_to_master"
                            );
                        }
                        Err(err) => {
                            warn!(
                                job_id = %job_id,
                                error = %err,
                                "direct_r2_complete_error_falling_back_to_master"
                            );
                        }
                    }
                }
                Err(err) => {
                    warn!(
                        job_id = %job_id,
                        error = %err,
                        "direct_r2_put_failed_falling_back_to_master"
                    );
                }
            }
        }

        if !uploaded_direct {
            info!(
                job_id = %job_id,
                size_bytes = file_size,
                "uploading_exported_mp4_to_master"
            );

            let upload_filename = format!("{job_id}.mp4");
            let upload = MultipartUpload {
                path: "/api/v1/nodes/upload-export-file",
                text_fields: &[("job_id", job_id.as_str())],
                file_field: "file",
                filename: &upload_filename,
                mime_type: "video/mp4",
                timeout: Duration::from_secs(600),
            };
            let resp = client.post_multipart_file(&upload, &out_mp4).await?;

            if !resp.status().is_success() {
                let status = resp.status().as_u16();
                let detail = resp.text().await.unwrap_or_default();
                return Err(EdgeError::MasterRejected {
                    endpoint: "/api/v1/nodes/upload-export-file",
                    status,
                    detail,
                });
            }
        }

        info!(job_id = %job_id, "distributed_export_job_completed");
        Ok(())
    }
    .await;

    if let Err(ref err) = result {
        error!(job_id = %job_id, error = %err, "distributed_export_job_failed");
        let fail_req = ExportFailRequest {
            job_id: job_id.clone(),
            error: err.to_string(),
        };
        let _ = client
            .post_json(
                "/api/v1/nodes/fail-export-job",
                &fail_req,
                Duration::from_secs(15),
            )
            .await;
    }

    let _ = tokio::fs::remove_dir_all(&edir).await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_auth_attachment_enforces_strict_origin_match() {
        assert!(should_attach_node_auth(
            "https://api.streamkeeper.example/api/v1/media/abc/index.m3u8",
            "https://api.streamkeeper.example"
        ));
        assert!(should_attach_node_auth(
            "https://api.streamkeeper.example:443/api/v1/media/abc/index.m3u8",
            "https://api.streamkeeper.example"
        ));
        assert!(should_attach_node_auth(
            "http://127.0.0.1:9000/api/v1/media/abc/index.m3u8",
            "http://127.0.0.1:9000"
        ));

        // Scheme mismatch
        assert!(!should_attach_node_auth(
            "http://api.streamkeeper.example/api/v1/media/abc/index.m3u8",
            "https://api.streamkeeper.example"
        ));
        // Port mismatch
        assert!(!should_attach_node_auth(
            "https://api.streamkeeper.example:8443/api/v1/media/abc/index.m3u8",
            "https://api.streamkeeper.example"
        ));
        // Host spoofing / attacker origin
        assert!(!should_attach_node_auth(
            "https://api.streamkeeper.example.evil.com/index.m3u8",
            "https://api.streamkeeper.example"
        ));
        // Non-HTTP schemes
        assert!(!should_attach_node_auth(
            "file:///etc/passwd",
            "https://api.streamkeeper.example"
        ));
        // Embedded credentials smuggling
        assert!(!should_attach_node_auth(
            "https://user:pass@api.streamkeeper.example/index.m3u8",
            "https://api.streamkeeper.example"
        ));
    }

    #[test]
    fn resolve_playlist_url_rewrites_media_prefix() {
        assert_eq!(
            resolve_export_playlist_url("/media/abc/index.m3u8", "https://master.local/"),
            "https://master.local/api/v1/media/abc/index.m3u8"
        );
        assert_eq!(
            resolve_export_playlist_url("/api/v1/media/abc/index.m3u8", "https://master.local"),
            "https://master.local/api/v1/media/abc/index.m3u8"
        );
        assert_eq!(
            resolve_export_playlist_url("https://cdn.other.com/a.m3u8", "https://master.local"),
            "https://cdn.other.com/a.m3u8"
        );
    }

    #[test]
    fn direct_upload_url_enforces_https_public_no_userinfo() {
        assert!(is_valid_direct_upload_url(
            "https://acc12345.r2.cloudflarestorage.com/streamkeeper-assets/exports/job1.mp4?X-Amz-Signature=abc"
        ));
        assert!(!is_valid_direct_upload_url(
            "http://acc12345.r2.cloudflarestorage.com/streamkeeper-assets/exports/job1.mp4"
        ));
        assert!(!is_valid_direct_upload_url(
            "https://127.0.0.1/exports/job1.mp4"
        ));
        assert!(!is_valid_direct_upload_url(
            "https://user:pass@acc12345.r2.cloudflarestorage.com/exports/job1.mp4"
        ));
        assert!(!is_valid_direct_upload_url(""));
    }
}
