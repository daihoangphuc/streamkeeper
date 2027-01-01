//! `EdgeWorkerNode` daemon orchestration: registration, heartbeat, claim, export & sweeper loops.

use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use serde_json::Value;
use sysinfo::System;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tracing::{debug, error, info, warn};
use uuid::Uuid;

use crate::api_types::{
    ClaimJobRequest, ClaimJobResponse, ExportJobClaimRequest, ExportJobClaimResponse,
    NodeHeartbeatRequest, NodeHeartbeatResponse, NodeRegisterRequest, NodeRegisterResponse,
};
use crate::config::{
    is_loopback_url, is_safe_master_resolver_list, jittered_poll_duration, normalize_hls_container,
    EdgeConfig, AGENT_VERSION,
};
use crate::error::{EdgeError, Result};
use crate::exporter::run_export_job;
use crate::master_client::MasterClient;
use crate::recorder::{run_recording_job, RecordingContext};
use crate::retained::{retained_session_ids, retained_sweeper_loop, FloodGate};
use crate::telemetry::TelemetryCollector;
use crate::tiktok_resolver::build_public_client;

/// RAII guard ensuring an active job ID is always removed when its task exits or is dropped.
struct ActiveJobGuard {
    active_ids: Arc<Mutex<HashSet<String>>>,
    id: String,
}

impl Drop for ActiveJobGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.active_ids.lock() {
            guard.remove(&self.id);
        }
    }
}

/// Shared lock-safe state across daemon loops and spawned recording/export tasks.
pub struct EdgeWorkerNode {
    config: EdgeConfig,
    master: MasterClient,
    public_client: reqwest::Client,
    telemetry: TelemetryCollector,
    flood_gate: FloodGate,
    region: RwLock<String>,
    max_slots: AtomicUsize,
    resolver_url: RwLock<String>,
    hls_container: RwLock<String>,
    claim_poll_interval: RwLock<Duration>,
    jitter_state: Mutex<u64>,
    active_ids: Arc<Mutex<HashSet<String>>>,
    job_handles: Mutex<Vec<JoinHandle<()>>>,
}

impl EdgeWorkerNode {
    /// Construct a new standalone edge worker node from [`EdgeConfig`].
    pub fn new(config: EdgeConfig) -> Result<Arc<Self>> {
        std::fs::create_dir_all(&config.scratch_dir).map_err(|source| EdgeError::Io {
            context: "create_scratch_dir",
            source,
        })?;

        if config.master_api_url.starts_with("http://") && !is_loopback_url(&config.master_api_url)
        {
            warn!(
                master = %config.master_api_url,
                "master_api_url_uses_plaintext_http_on_non_loopback_host"
            );
        }

        let master = MasterClient::new(
            config.master_api_url.clone(),
            &config.node_name,
            config.worker_auth_token.clone(),
        )?;
        let public_client = build_public_client()?;

        let region = config.node_region.clone();
        let max_slots = config.max_concurrent_slots;
        let resolver_url = config.resolver_url.clone();
        let hls_container = config.hls_container.clone();
        let claim_poll_interval = config.claim_poll_interval;
        let jitter_seed = (Uuid::new_v4().as_u128() as u64) | 1;

        Ok(Arc::new(Self {
            config,
            master,
            public_client,
            telemetry: TelemetryCollector::new(),
            flood_gate: FloodGate::new(),
            region: RwLock::new(region),
            max_slots: AtomicUsize::new(max_slots),
            resolver_url: RwLock::new(resolver_url),
            hls_container: RwLock::new(hls_container),
            claim_poll_interval: RwLock::new(claim_poll_interval),
            jitter_state: Mutex::new(jitter_seed),
            active_ids: Arc::new(Mutex::new(HashSet::new())),
            job_handles: Mutex::new(Vec::new()),
        }))
    }

    /// Current effective node region (may be refined from Geo-IP when initially `default`/`global`).
    pub fn current_region(&self) -> String {
        self.region
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| self.config.node_region.clone())
    }

    /// Current effective max concurrent recording/export slots.
    pub fn current_max_slots(&self) -> usize {
        self.max_slots.load(Ordering::Relaxed)
    }

    /// Current effective Cloudflare Worker Resolver URL.
    pub fn current_resolver_url(&self) -> String {
        self.resolver_url
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    /// Current effective HLS container format (`"ts"` or `"fmp4"`), dynamically synced from Master
    /// unless explicitly overridden locally via `HLS_CONTAINER`.
    pub fn current_hls_container(&self) -> String {
        self.hls_container
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| self.config.hls_container.clone())
    }

    /// Current effective claim-poll base interval, dynamically synced from Master
    /// unless explicitly overridden locally via a numeric `CLAIM_POLL_INTERVAL`.
    pub fn current_claim_poll_interval(&self) -> Duration {
        self.claim_poll_interval
            .read()
            .map(|g| *g)
            .unwrap_or(self.config.claim_poll_interval)
    }

    fn next_jitter_unit(&self) -> f64 {
        let Ok(mut guard) = self.jitter_state.lock() else {
            return 0.5;
        };
        let mut x = *guard;
        if x == 0 {
            x = 0x9E37_79B9_7F4A_7C15;
        }
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        *guard = x;
        let mixed = x.wrapping_mul(0x2545_F491_4F6C_DD1D);
        ((mixed >> 11) as f64) / ((1_u64 << 53) as f64)
    }

    fn sync_claim_poll_interval_from_master(&self, raw: Option<f64>, source: &'static str) {
        if self.config.has_local_claim_poll_interval {
            return;
        }
        let Some(secs) = raw.filter(|v| v.is_finite() && *v > 0.0) else {
            return;
        };
        let clamped = Duration::from_secs_f64(secs.clamp(0.1, 60.0));
        let prev = if let Ok(mut guard) = self.claim_poll_interval.write() {
            if (guard.as_secs_f64() - clamped.as_secs_f64()).abs() > 0.01 {
                let old = *guard;
                *guard = clamped;
                Some(old)
            } else {
                None
            }
        } else {
            None
        };
        if let Some(old) = prev {
            info!(
                old_secs = old.as_secs_f64(),
                new_secs = clamped.as_secs_f64(),
                source = source,
                "sync_claim_poll_interval_from_master"
            );
        }
    }

    fn sync_hls_container_from_master(&self, raw: Option<&str>, source: &'static str) {
        if self.config.has_local_hls_container {
            return;
        }
        let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return;
        };
        let normalized = normalize_hls_container(trimmed);
        let prev = if let Ok(mut guard) = self.hls_container.write() {
            if *guard != normalized {
                let old = guard.clone();
                *guard = normalized.clone();
                Some(old)
            } else {
                None
            }
        } else {
            None
        };
        if let Some(old) = prev {
            info!(
                old_container = %old,
                new_container = %normalized,
                source = source,
                "sync_hls_container_from_master"
            );
        }
    }

    /// Snapshot currently active job identifiers (recording session IDs + `export-<id>`).
    pub fn active_job_ids(&self) -> Vec<String> {
        self.active_ids
            .lock()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Direct reference to the authenticated Master Control Plane HTTP client.
    pub fn master_client(&self) -> &MasterClient {
        &self.master
    }

    /// Direct reference to the clean unauthenticated public HTTP client.
    pub fn public_client(&self) -> &reqwest::Client {
        &self.public_client
    }

    /// Direct reference to the shared FloodWait gate.
    pub fn flood_gate(&self) -> &FloodGate {
        &self.flood_gate
    }

    async fn collect_system_info_and_update_region(&self) -> Value {
        let cur_region = self.current_region();
        let info = self
            .telemetry
            .collect_hardware_system_info(
                &self.public_client,
                &cur_region,
                &self.config.scratch_dir,
            )
            .await;

        if let Some(geo_code) = info
            .get("geo")
            .and_then(|g| g.get("country_code"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if cur_region.is_empty()
                || cur_region.eq_ignore_ascii_case("default")
                || cur_region.eq_ignore_ascii_case("global")
            {
                if let Ok(mut guard) = self.region.write() {
                    *guard = geo_code.to_ascii_lowercase();
                }
            }
        }
        info
    }

    /// Register this edge worker node with Master Control Plane (`POST /api/v1/nodes/register`).
    pub async fn register(&self) -> bool {
        let system_info = self.collect_system_info_and_update_region().await;
        let hostname = System::host_name().unwrap_or_else(|| "unknown".to_owned());
        let payload = NodeRegisterRequest {
            node_name: self.config.node_name.clone(),
            hostname,
            region: self.current_region(),
            max_slots: self.current_max_slots(),
            version: AGENT_VERSION.to_owned(),
            auth_token: self.master.current_token(),
            system_info,
        };

        match self
            .master
            .post_json("/api/v1/nodes/register", &payload, Duration::from_secs(20))
            .await
        {
            Ok(resp) => {
                let status = resp.status();
                let content_type = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let code = status.as_u16();
                if code == 200 {
                    match resp.json::<NodeRegisterResponse>().await {
                        Ok(reg_data) => {
                            if let Some(issued) = reg_data
                                .worker_token
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                self.master.update_token(issued.to_owned());
                            }
                            if !self.config.has_local_resolver_url {
                                if let Some(master_res) = reg_data
                                    .resolver_url
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                {
                                    if is_safe_master_resolver_list(master_res) {
                                        if let Ok(mut guard) = self.resolver_url.write() {
                                            *guard = master_res.to_owned();
                                        }
                                    } else {
                                        warn!("rejected_unsafe_master_resolver_url");
                                    }
                                }
                            }
                            self.sync_hls_container_from_master(
                                reg_data.hls_container.as_deref(),
                                "register",
                            );
                            self.sync_claim_poll_interval_from_master(
                                reg_data.claim_poll_interval_seconds,
                                "register",
                            );
                            info!(
                                node_name = %self.config.node_name,
                                master = %self.config.master_api_url,
                                resolver_enabled = !self.current_resolver_url().is_empty(),
                                hls_container = %self.current_hls_container(),
                                claim_poll_secs = self.current_claim_poll_interval().as_secs_f64(),
                                "edge_node_registered_success"
                            );
                            true
                        }
                        Err(err) => {
                            error!(error = %err, "edge_node_register_parse_error");
                            false
                        }
                    }
                } else if code == 401 {
                    error!(
                        node_name = %self.config.node_name,
                        hint = "WORKER_AUTH_TOKEN must be the unexpired token issued specifically for this node",
                        "edge_node_auth_unauthorized"
                    );
                    false
                } else if matches!(code, 502..=504) {
                    warn!(
                        status_code = code,
                        hint = "Master server is deploying or temporarily unreachable behind reverse proxy",
                        "edge_node_register_waiting_for_master"
                    );
                    false
                } else {
                    let body = resp.text().await.unwrap_or_default();
                    let is_html =
                        body.trim_start().starts_with('<') || content_type.contains("html");
                    let detail = if is_html {
                        format!(
                            "HTTP {} ({})",
                            code,
                            status.canonical_reason().unwrap_or("Error")
                        )
                    } else {
                        body.chars().take(200).collect()
                    };
                    error!(
                        status_code = code,
                        detail = %detail,
                        "edge_node_register_failed"
                    );
                    false
                }
            }
            Err(err) => {
                error!(error = %err, "edge_node_register_connection_error");
                false
            }
        }
    }

    /// Execute one heartbeat tick (`POST /api/v1/nodes/heartbeat`), returning `true` on HTTP 200.
    pub async fn send_heartbeat_once(&self, include_system_info: bool) -> bool {
        let telemetry = self
            .telemetry
            .sample_telemetry(&self.config.scratch_dir)
            .await;
        let active_session_ids = self.active_job_ids();
        let retained_ids = retained_session_ids(&self.config.scratch_dir).await;
        let system_info = if include_system_info {
            Some(self.collect_system_info_and_update_region().await)
        } else {
            None
        };

        let payload = NodeHeartbeatRequest {
            node_name: self.config.node_name.clone(),
            cpu_usage_pct: telemetry.cpu,
            memory_usage_pct: telemetry.mem,
            disk_free_gb: telemetry.disk_free,
            active_slots: active_session_ids.len(),
            active_session_ids,
            retained_session_ids: retained_ids,
            system_info,
        };

        match self
            .master
            .post_json("/api/v1/nodes/heartbeat", &payload, Duration::from_secs(20))
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(hb) = resp.json::<NodeHeartbeatResponse>().await {
                    if let Some(new_slots) = hb.max_slots.filter(|&n| n > 0) {
                        let old_slots = self.max_slots.swap(new_slots, Ordering::Relaxed);
                        if old_slots != new_slots {
                            info!(
                                old_slots = old_slots,
                                new_slots = new_slots,
                                "sync_max_slots_from_master"
                            );
                        }
                    }
                    if !self.config.has_local_resolver_url {
                        let master_res = hb.resolver_url.as_deref().unwrap_or("").trim().to_owned();
                        if !master_res.is_empty() && !is_safe_master_resolver_list(&master_res) {
                            warn!("rejected_unsafe_master_resolver_url_heartbeat");
                        } else {
                            let changed = if let Ok(mut guard) = self.resolver_url.write() {
                                if *guard != master_res {
                                    *guard = master_res;
                                    true
                                } else {
                                    false
                                }
                            } else {
                                false
                            };
                            if changed {
                                info!(
                                    resolver_enabled = !self.current_resolver_url().is_empty(),
                                    "sync_resolver_url_from_master"
                                );
                            }
                        }
                    }
                    self.sync_hls_container_from_master(hb.hls_container.as_deref(), "heartbeat");
                    self.sync_claim_poll_interval_from_master(
                        hb.claim_poll_interval_seconds,
                        "heartbeat",
                    );
                }
                true
            }
            Ok(resp) => {
                warn!(status = resp.status().as_u16(), "heartbeat_rejected");
                false
            }
            Err(err) => {
                warn!(error = %err, "heartbeat_failed");
                false
            }
        }
    }

    async fn heartbeat_loop(self: Arc<Self>, cancel: CancellationToken) {
        let mut hb_tick: u64 = 0;
        loop {
            let include_full = hb_tick % 6 == 0;
            hb_tick = hb_tick.wrapping_add(1);
            self.send_heartbeat_once(include_full).await;

            tokio::select! {
                () = cancel.cancelled() => break,
                () = tokio::time::sleep(self.config.heartbeat_interval) => {}
            }
        }
    }

    fn prune_finished_handles(&self) {
        if let Ok(mut handles) = self.job_handles.lock() {
            handles.retain(|h| !h.is_finished());
        }
    }

    fn register_active_job(&self, id: String) -> Option<ActiveJobGuard> {
        let mut guard = self.active_ids.lock().ok()?;
        if guard.contains(&id) {
            return None;
        }
        guard.insert(id.clone());
        Some(ActiveJobGuard {
            active_ids: Arc::clone(&self.active_ids),
            id,
        })
    }

    fn track_handle(&self, handle: JoinHandle<()>) {
        if let Ok(mut handles) = self.job_handles.lock() {
            handles.push(handle);
        }
    }

    async fn claim_and_run_loop(
        self: Arc<Self>,
        loop_cancel: CancellationToken,
        job_cancel: CancellationToken,
    ) {
        loop {
            self.prune_finished_handles();

            let active_count = self.active_ids.lock().map(|g| g.len()).unwrap_or(0);
            if active_count < self.current_max_slots() {
                if self.config.enable_distributed_export {
                    let req = ExportJobClaimRequest {
                        node_name: self.config.node_name.clone(),
                    };
                    match self
                        .master
                        .post_json(
                            "/api/v1/nodes/claim-export-job",
                            &req,
                            Duration::from_secs(15),
                        )
                        .await
                    {
                        Ok(resp) if resp.status().is_success() => {
                            if let Ok(exp_data) = resp.json::<ExportJobClaimResponse>().await {
                                if exp_data.has_job {
                                    if let Some(job_info) = exp_data.job {
                                        let export_id = format!("export-{}", job_info.job_id);
                                        if let Some(guard) = self.register_active_job(export_id) {
                                            info!(job_id = %job_info.job_id, "claimed_export_job");
                                            let node_ref = Arc::clone(&self);
                                            let child_cancel = job_cancel.child_token();
                                            let handle = tokio::spawn(async move {
                                                let _guard = guard;
                                                let _ = run_export_job(
                                                    &node_ref.master,
                                                    &node_ref.config.scratch_dir,
                                                    job_info,
                                                    child_cancel,
                                                )
                                                .await;
                                            });
                                            self.track_handle(handle);
                                            if loop_cancel.is_cancelled() {
                                                break;
                                            }
                                            continue;
                                        }
                                    }
                                }
                            }
                        }
                        Ok(_) => {}
                        Err(err) => {
                            debug!(error = %err, "claim_export_poll_error");
                        }
                    }
                }

                let req = ClaimJobRequest {
                    node_name: self.config.node_name.clone(),
                    region: self.current_region(),
                };
                match self
                    .master
                    .post_json("/api/v1/nodes/claim-job", &req, Duration::from_secs(20))
                    .await
                {
                    Ok(resp) if resp.status().is_success() => {
                        if let Ok(data) = resp.json::<ClaimJobResponse>().await {
                            if data.has_job {
                                if let Some(sess) = data.session {
                                    let session_id = sess.id.clone();
                                    if let Some(guard) =
                                        self.register_active_job(session_id.clone())
                                    {
                                        info!(
                                            session_id = %session_id,
                                            username = sess.external_username.as_deref().unwrap_or("unknown"),
                                            "claimed_job"
                                        );
                                        let node_ref = Arc::clone(&self);
                                        let child_cancel = job_cancel.child_token();
                                        let handle = tokio::spawn(async move {
                                            let _guard = guard;
                                            let resolver_url = node_ref.current_resolver_url();
                                            let hls_container = node_ref.current_hls_container();
                                            let ctx = RecordingContext {
                                                client: &node_ref.master,
                                                public_client: &node_ref.public_client,
                                                flood_gate: &node_ref.flood_gate,
                                                node_name: &node_ref.config.node_name,
                                                scratch_dir: &node_ref.config.scratch_dir,
                                                hls_segment_seconds: node_ref
                                                    .config
                                                    .hls_segment_seconds,
                                                hls_container: &hls_container,
                                                recorder_engine: &node_ref.config.recorder_engine,
                                                resolver_url: &resolver_url,
                                                resolver_key: &node_ref.config.resolver_key,
                                            };
                                            if let Err(err) =
                                                run_recording_job(&ctx, sess, child_cancel).await
                                            {
                                                error!(
                                                    session_id = %session_id,
                                                    error = %err,
                                                    "recording_job_error"
                                                );
                                            }
                                        });
                                        self.track_handle(handle);
                                    }
                                }
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(err) => {
                        warn!(error = %err, "claim_job_poll_error");
                    }
                }
            }

            let sleep_dur =
                jittered_poll_duration(self.current_claim_poll_interval(), self.next_jitter_unit());
            tokio::select! {
                () = loop_cancel.cancelled() => break,
                () = tokio::time::sleep(sleep_dur) => {}
            }
        }
    }

    /// Run the edge worker daemon until `shutdown` is cancelled, then drain all active jobs cleanly.
    pub async fn run(self: Arc<Self>, shutdown: CancellationToken) {
        info!(
            node = %self.config.node_name,
            region = %self.current_region(),
            master = %self.config.master_api_url,
            max_slots = self.current_max_slots(),
            version = AGENT_VERSION,
            "starting_edge_worker_daemon"
        );

        let mut registered = false;
        while !shutdown.is_cancelled() && !registered {
            registered = self.register().await;
            if !registered {
                warn!("retry_register_in_5s");
                tokio::select! {
                    () = shutdown.cancelled() => break,
                    () = tokio::time::sleep(Duration::from_secs(5)) => {}
                }
            }
        }

        if shutdown.is_cancelled() {
            info!("edge_worker_shutting_down");
            return;
        }

        let loop_cancel = shutdown.child_token();
        let job_cancel = CancellationToken::new();

        let hb_node = Arc::clone(&self);
        let hb_cancel = loop_cancel.clone();
        let heartbeat_task = tokio::spawn(async move {
            hb_node.heartbeat_loop(hb_cancel).await;
        });

        let claim_node = Arc::clone(&self);
        let claim_cancel = loop_cancel.clone();
        let claim_job_cancel = job_cancel.clone();
        let claim_task = tokio::spawn(async move {
            claim_node
                .claim_and_run_loop(claim_cancel, claim_job_cancel)
                .await;
        });

        let sweep_node = Arc::clone(&self);
        let sweep_cancel = loop_cancel.clone();
        let sweeper_task = tokio::spawn(async move {
            retained_sweeper_loop(
                &sweep_node.master,
                &sweep_node.config.node_name,
                &sweep_node.config.scratch_dir,
                &sweep_node.flood_gate,
                Arc::clone(&sweep_node.active_ids),
                sweep_node.config.sweeper_interval,
                sweep_cancel,
            )
            .await;
        });

        shutdown.cancelled().await;
        info!("edge_worker_shutting_down");

        let _ = tokio::join!(heartbeat_task, claim_task, sweeper_task);

        let pending_handles: Vec<JoinHandle<()>> = self
            .job_handles
            .lock()
            .map(|mut g| g.drain(..).filter(|h| !h.is_finished()).collect())
            .unwrap_or_default();

        if !pending_handles.is_empty() {
            info!(
                count = pending_handles.len(),
                "waiting_for_active_jobs_to_finalize"
            );
            job_cancel.cancel();
            let abort_handles: Vec<tokio::task::AbortHandle> = pending_handles
                .iter()
                .map(JoinHandle::abort_handle)
                .collect();
            let drain_fut = async {
                for handle in pending_handles {
                    let _ = handle.await;
                }
            };
            if tokio::time::timeout(Duration::from_secs(45), drain_fut)
                .await
                .is_err()
            {
                warn!(
                    count = abort_handles.len(),
                    "active_jobs_shutdown_drain_timeout_exceeded"
                );
                for ah in abort_handles {
                    ah.abort();
                }
            }
        }
    }
}
