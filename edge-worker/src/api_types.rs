//! Strongly-typed Master Control Plane API payloads (`/api/v1/nodes/*`).

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Single live stream candidate (FLV or HLS rendition).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamCandidate {
    pub url: String,
    #[serde(default)]
    pub protocol: String,
    #[serde(default)]
    pub quality: String,
}

impl StreamCandidate {
    /// Returns true if candidate is an HLS (`.m3u8`) stream.
    #[inline]
    pub fn is_hls(&self) -> bool {
        self.protocol.eq_ignore_ascii_case("hls") || self.url.contains(".m3u8")
    }

    /// Returns true if candidate is an FLV (`.flv`) stream.
    #[inline]
    pub fn is_flv(&self) -> bool {
        self.protocol.eq_ignore_ascii_case("flv") || self.url.contains(".flv")
    }
}

/// `POST /api/v1/nodes/register` request payload.
#[derive(Clone, Serialize)]
pub struct NodeRegisterRequest {
    pub node_name: String,
    pub hostname: String,
    pub region: String,
    pub max_slots: usize,
    pub version: String,
    pub auth_token: String,
    pub system_info: Value,
}

impl fmt::Debug for NodeRegisterRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NodeRegisterRequest")
            .field("node_name", &self.node_name)
            .field("hostname", &self.hostname)
            .field("region", &self.region)
            .field("max_slots", &self.max_slots)
            .field("version", &self.version)
            .field("auth_token", &"[REDACTED]")
            .field("system_info", &self.system_info)
            .finish()
    }
}

/// `POST /api/v1/nodes/register` response payload.
#[derive(Clone, Default, Deserialize)]
pub struct NodeRegisterResponse {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub node_id: Option<String>,
    #[serde(default)]
    pub node_name: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub heartbeat_interval_seconds: Option<u64>,
    #[serde(default)]
    pub resolver_url: Option<String>,
    #[serde(default)]
    pub hls_container: Option<String>,
    #[serde(default)]
    pub claim_poll_interval_seconds: Option<f64>,
    #[serde(default)]
    pub worker_token: Option<String>,
}

impl fmt::Debug for NodeRegisterResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NodeRegisterResponse")
            .field("status", &self.status)
            .field("node_id", &self.node_id)
            .field("node_name", &self.node_name)
            .field("region", &self.region)
            .field(
                "heartbeat_interval_seconds",
                &self.heartbeat_interval_seconds,
            )
            .field("resolver_url", &self.resolver_url)
            .field("hls_container", &self.hls_container)
            .field(
                "claim_poll_interval_seconds",
                &self.claim_poll_interval_seconds,
            )
            .field(
                "worker_token",
                &self.worker_token.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

/// `POST /api/v1/nodes/heartbeat` request payload.
#[derive(Debug, Clone, Serialize)]
pub struct NodeHeartbeatRequest {
    pub node_name: String,
    pub cpu_usage_pct: f64,
    pub memory_usage_pct: f64,
    pub disk_free_gb: f64,
    pub active_slots: usize,
    pub active_session_ids: Vec<String>,
    /// Sessions whose unuploaded tail is retained on local disk. Optional
    /// for backward compatibility with older masters (unknown fields are
    /// ignored) and omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retained_session_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_info: Option<Value>,
}

/// `POST /api/v1/nodes/heartbeat` response payload.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct NodeHeartbeatResponse {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub ack_at: Option<String>,
    #[serde(default)]
    pub max_slots: Option<usize>,
    #[serde(default)]
    pub node_status: Option<String>,
    #[serde(default)]
    pub resolver_url: Option<String>,
    #[serde(default)]
    pub hls_container: Option<String>,
    #[serde(default)]
    pub claim_poll_interval_seconds: Option<f64>,
}

/// `POST /api/v1/nodes/claim-job` request payload.
#[derive(Debug, Clone, Serialize)]
pub struct ClaimJobRequest {
    pub node_name: String,
    pub region: String,
}

/// Claimed recording session returned by Master Control Plane.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ClaimedSession {
    pub id: String,
    #[serde(default)]
    pub target_id: Option<String>,
    #[serde(default)]
    pub external_username: Option<String>,
    #[serde(default)]
    pub platform: Option<String>,
    #[serde(default)]
    pub quality_pref: Option<String>,
    #[serde(default)]
    pub room_id: Option<String>,
    #[serde(default)]
    pub stream_urls: Vec<StreamCandidate>,
    #[serde(default)]
    pub stream_url: Option<String>,
}

/// `POST /api/v1/nodes/claim-job` response payload.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ClaimJobResponse {
    #[serde(default)]
    pub has_job: bool,
    #[serde(default)]
    pub session: Option<ClaimedSession>,
    #[serde(default)]
    pub reason: Option<String>,
}

/// `POST /api/v1/nodes/refresh-stream` request payload.
#[derive(Debug, Clone, Serialize)]
pub struct RefreshStreamRequest {
    pub node_name: String,
    pub session_id: String,
}

/// `POST /api/v1/nodes/refresh-stream` response payload.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct RefreshStreamResponse {
    #[serde(default)]
    pub candidates: Vec<StreamCandidate>,
    #[serde(default)]
    pub is_live: Option<bool>,
}

/// `POST /api/v1/nodes/report-progress` request payload.
#[derive(Debug, Clone, Serialize)]
pub struct ProgressReportRequest {
    pub session_id: String,
    pub node_name: String,
    pub phase: String,
    pub progress_done: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_bytes_done: Option<u64>,
}

/// `POST /api/v1/nodes/report-progress` response payload.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ProgressReportResponse {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub should_stop: bool,
}

/// `POST /api/v1/nodes/finish-job` request payload.
#[derive(Debug, Clone, Serialize)]
pub struct FinishJobRequest {
    pub session_id: String,
    pub node_name: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_count: Option<usize>,
}

/// `POST /api/v1/nodes/claim-export-job` request payload.
#[derive(Debug, Clone, Serialize)]
pub struct ExportJobClaimRequest {
    pub node_name: String,
}

/// Distributed MP4 export job claimed from Master.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ExportJobInfo {
    pub job_id: String,
    #[serde(default)]
    pub recording_id: Option<String>,
    #[serde(default)]
    pub playlist_url: String,
    #[serde(default)]
    pub duration_seconds: Option<f64>,
    #[serde(default)]
    pub direct_upload_url: Option<String>,
    #[serde(default)]
    pub direct_upload_key: Option<String>,
}

/// `POST /api/v1/nodes/claim-export-job` response payload.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ExportJobClaimResponse {
    #[serde(default)]
    pub has_job: bool,
    #[serde(default)]
    pub job: Option<ExportJobInfo>,
}

/// `POST /api/v1/nodes/report-export-progress` request payload.
#[derive(Debug, Clone, Serialize)]
pub struct ExportProgressRequest {
    pub job_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub out_time_seconds: Option<f64>,
    pub phase: &'static str,
}

/// `POST /api/v1/nodes/fail-export-job` request payload.
#[derive(Debug, Clone, Serialize)]
pub struct ExportFailRequest {
    pub job_id: String,
    pub error: String,
}

/// `POST /api/v1/nodes/complete-export-job` request payload after direct-to-R2 PUT.
#[derive(Debug, Clone, Serialize)]
pub struct CompleteExportJobRequest {
    pub job_id: String,
    pub storage_key: String,
    pub size_bytes: u64,
}
