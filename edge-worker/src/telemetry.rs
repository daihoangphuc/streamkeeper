//! Host hardware, OS, runtime, and Geo-IP telemetry collector.
//!
//! Static host specifications (CPU model/cores, OS distro, FFmpeg version, Geo IP)
//! are discovered once per process so 10s/60s heartbeats stay ultra-fast and never
//! stall the Tokio async event loop.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sysinfo::{CpuRefreshKind, Disks, MemoryRefreshKind, RefreshKind, System};
use tokio::process::Command;
use tokio::sync::OnceCell;
use tokio::time::timeout;

use crate::config::{AGENT_VERSION, MAX_JSON_BODY_BYTES};
use crate::tiktok_resolver::read_bounded_text;

/// Lightweight dynamic telemetry pushed on every heartbeat.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct SystemTelemetry {
    pub cpu: f64,
    pub mem: f64,
    pub disk_free: f64,
}

/// Cached geographic/network metadata discovered once via public endpoints.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeoInfo {
    pub country: String,
    pub country_code: String,
    pub city: String,
    pub ip: Option<String>,
    pub isp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
}

#[derive(Debug, Clone)]
struct StaticHostInfo {
    cpu_model: String,
    cpu_cores: usize,
    cpu_quota_cores: Option<f64>,
    cpu_arch: String,
    kernel_ver: String,
    cloud_provider: String,
    host_distro: String,
    is_container: bool,
    container_env: String,
    ffmpeg_ver: String,
}

/// Discovered cgroup v2 / v1 directories for the current process.
#[derive(Debug, Clone, Default)]
struct CgroupPaths {
    v2_dir: Option<PathBuf>,
    v1_mem_dir: Option<PathBuf>,
    v1_cpu_dir: Option<PathBuf>,
    v1_cpuacct_dir: Option<PathBuf>,
}

/// Stateful container CPU usage delta tracker (cgroup v2 -> cgroup v1 -> process fallback).
#[derive(Debug, Default)]
struct CgroupCpuSampler {
    last_at: Option<Instant>,
    last_usage_usec: Option<u64>,
    last_pct: f64,
    last_source: &'static str,
}

impl CgroupCpuSampler {
    fn new(paths: &CgroupPaths, is_container: bool) -> Self {
        let mut sampler = Self {
            last_at: None,
            last_usage_usec: None,
            last_pct: 0.0,
            last_source: "host",
        };
        if let Some((usage_usec, source)) = read_container_cpu_usage_usec(paths, is_container) {
            sampler.last_at = Some(Instant::now());
            sampler.last_usage_usec = Some(usage_usec);
            sampler.last_source = source;
        }
        sampler
    }

    /// Sample container CPU % from cgroup v2 `cpu.stat`, cgroup v1 `cpuacct.usage`,
    /// or process `/proc/self/stat` fallback when inside a container.
    ///
    /// Returns `None` only on non-container (VPS native) hosts without a CPU quota,
    /// so VPS nodes use host-wide `sysinfo::System::global_cpu_usage()`.
    fn sample_at(
        &mut self,
        paths: &CgroupPaths,
        now: Instant,
        host_cores: usize,
        is_container: bool,
    ) -> Option<(f64, &'static str)> {
        let hard_quota = read_cgroup_cpu_quota_cores_paths(paths, host_cores);
        if hard_quota.is_none() && !is_container {
            return None;
        }
        let (usage_usec, source) = read_container_cpu_usage_usec(paths, is_container)?;
        let denom_cores = hard_quota
            .or_else(|| read_cgroup_cpu_weight_cores_paths(paths, host_cores))
            .unwrap_or_else(|| {
                let avail = std::thread::available_parallelism()
                    .map(usize::from)
                    .unwrap_or(1);
                (avail.min(host_cores.max(1))) as f64
            })
            .max(0.1);

        match (self.last_at, self.last_usage_usec) {
            (Some(prev_at), Some(prev_usage)) => {
                let elapsed_usec =
                    now.saturating_duration_since(prev_at).as_secs_f64() * 1_000_000.0;
                // Reuse the last smooth reading when sampled back-to-back (<0.5s),
                // e.g. `sample_telemetry` immediately followed by `collect_hardware_system_info`.
                if elapsed_usec < 500_000.0 {
                    return Some((self.last_pct, self.last_source));
                }
                let delta_usec = usage_usec.saturating_sub(prev_usage) as f64;
                let pct = ((delta_usec / (elapsed_usec * denom_cores)) * 100.0).clamp(0.0, 100.0);
                self.last_at = Some(now);
                self.last_usage_usec = Some(usage_usec);
                self.last_pct = pct;
                self.last_source = source;
                Some((pct, source))
            }
            _ => {
                self.last_at = Some(now);
                self.last_usage_usec = Some(usage_usec);
                self.last_source = source;
                Some((self.last_pct, source))
            }
        }
    }
}

/// Stateful telemetry collector keeping a single `sysinfo::System`, `Disks`,
/// and container-aware cgroup CPU delta sampler without per-tick heap churn.
pub struct TelemetryCollector {
    sys: Arc<Mutex<System>>,
    disks: Arc<Mutex<Disks>>,
    cgroup_cpu: Arc<Mutex<CgroupCpuSampler>>,
    cgroup_paths: Arc<CgroupPaths>,
    is_container: bool,
    started_at: Instant,
    static_info: OnceLock<StaticHostInfo>,
    geo_info: OnceCell<GeoInfo>,
}

impl Default for TelemetryCollector {
    fn default() -> Self {
        Self::new()
    }
}

impl TelemetryCollector {
    /// Construct a collector pre-primed with initial CPU & memory readings.
    pub fn new() -> Self {
        let refresh = RefreshKind::nothing()
            .with_cpu(CpuRefreshKind::nothing().with_cpu_usage())
            .with_memory(MemoryRefreshKind::everything());
        let mut sys = System::new_with_specifics(refresh);
        sys.refresh_cpu_usage();
        let disks = Disks::new_with_refreshed_list();
        let cgroup_paths = Arc::new(discover_live_cgroup_paths());
        let is_container = detect_is_container(&cgroup_paths);
        let cgroup_cpu = CgroupCpuSampler::new(&cgroup_paths, is_container);
        Self {
            sys: Arc::new(Mutex::new(sys)),
            disks: Arc::new(Mutex::new(disks)),
            cgroup_cpu: Arc::new(Mutex::new(cgroup_cpu)),
            cgroup_paths,
            is_container,
            started_at: Instant::now(),
            static_info: OnceLock::new(),
            geo_info: OnceCell::new(),
        }
    }

    /// Return dynamic CPU %, RAM %, and free scratch disk GB offloaded to a blocking thread.
    pub async fn sample_telemetry(&self, scratch_dir: &Path) -> SystemTelemetry {
        let sys = Arc::clone(&self.sys);
        let disks = Arc::clone(&self.disks);
        let cgroup_cpu = Arc::clone(&self.cgroup_cpu);
        let cgroup_paths = Arc::clone(&self.cgroup_paths);
        let is_container = self.is_container;
        let scratch = scratch_dir.to_path_buf();
        tokio::task::spawn_blocking(move || {
            sample_telemetry_sync(
                &sys,
                &disks,
                &cgroup_cpu,
                &cgroup_paths,
                is_container,
                &scratch,
            )
        })
        .await
        .unwrap_or(SystemTelemetry {
            cpu: 0.0,
            mem: 0.0,
            disk_free: 10.0,
        })
    }

    /// Detect public IP / cloud zone once per process using an unauthenticated HTTP client.
    pub async fn detect_geo(&self, public_client: &reqwest::Client, region: &str) -> GeoInfo {
        self.geo_info
            .get_or_init(|| fetch_geo_once(public_client, region))
            .await
            .clone()
    }

    /// Build full `system_info` JSON matching Master Control Plane & Frontend `NodeDetailModal`.
    pub async fn collect_hardware_system_info(
        &self,
        public_client: &reqwest::Client,
        region: &str,
        scratch_dir: &Path,
    ) -> Value {
        let static_info = self.get_or_init_static_info().await;
        let geo = self.detect_geo(public_client, region).await;

        let sys = Arc::clone(&self.sys);
        let disks = Arc::clone(&self.disks);
        let cgroup_cpu = Arc::clone(&self.cgroup_cpu);
        let cgroup_paths = Arc::clone(&self.cgroup_paths);
        let is_container = static_info.is_container;
        let started_at = self.started_at;
        let scratch = scratch_dir.to_path_buf();
        let snap = tokio::task::spawn_blocking(move || {
            sample_full_snapshot_sync(
                &sys,
                &disks,
                &cgroup_cpu,
                &cgroup_paths,
                is_container,
                started_at,
                &scratch,
            )
        })
        .await
        .unwrap_or_default();

        let (uptime_secs, uptime_human) = (snap.uptime_secs, snap.uptime_human);
        let distro_label = format!(
            "{} ({})",
            static_info.host_distro, static_info.cloud_provider
        );

        json!({
            "cpu": {
                "model": static_info.cpu_model,
                "cores": static_info.cpu_cores,
                "quota_cores": static_info.cpu_quota_cores,
                "logical_cores": static_info.cpu_cores,
                "threads": static_info.cpu_cores,
                "architecture": static_info.cpu_arch,
                "arch": static_info.cpu_arch,
                "cpu_percent": snap.cpu_pct,
                "source": snap.cpu_source,
            },
            "memory": {
                "total_gb": snap.total_ram_gb,
                "available_gb": snap.avail_ram_gb,
                "used_gb": snap.used_ram_gb,
                "total_mb": snap.total_ram_mb,
                "used_mb": snap.used_ram_mb,
                "percent": snap.ram_pct,
                "source": snap.mem_source,
                "swap_total_gb": snap.total_swap_gb,
                "swap_used_gb": snap.used_swap_gb,
                "swap_free_gb": snap.free_swap_gb,
            },
            "disk": {
                "total_gb": snap.total_disk_gb,
                "free_gb": snap.free_disk_gb,
                "used_gb": snap.used_disk_gb,
                "scratch_dir": scratch_dir.to_string_lossy(),
                "percent": snap.disk_pct,
            },
            "os": {
                "distro": distro_label,
                "host_os": static_info.host_distro,
                "kernel": static_info.kernel_ver,
                "cloud_provider": static_info.cloud_provider,
                "is_container": static_info.is_container,
                "environment": static_info.container_env,
            },
            "runtime": {
                "uptime_seconds": uptime_secs,
                "uptime_human": uptime_human,
                "uptime_scope": snap.uptime_scope,
                "python_version": "Rust (native)",
                "ffmpeg_version": static_info.ffmpeg_ver,
                "node_agent_version": AGENT_VERSION,
            },
            "geo": geo,
        })
    }

    async fn get_or_init_static_info(&self) -> StaticHostInfo {
        if let Some(cached) = self.static_info.get() {
            return cached.clone();
        }
        let ffmpeg_ver = detect_ffmpeg_version().await;
        let cgroup_paths = Arc::clone(&self.cgroup_paths);
        let info =
            tokio::task::spawn_blocking(move || build_static_host_info(ffmpeg_ver, &cgroup_paths))
                .await
                .unwrap_or_else(|_| StaticHostInfo {
                    cpu_model: "Virtual CPU".to_owned(),
                    cpu_cores: 1,
                    cpu_quota_cores: None,
                    cpu_arch: std::env::consts::ARCH.to_owned(),
                    kernel_ver: "N/A".to_owned(),
                    cloud_provider: "Cloud VPS".to_owned(),
                    host_distro: std::env::consts::OS.to_owned(),
                    is_container: false,
                    container_env: "VPS Native".to_owned(),
                    ffmpeg_ver: "ffmpeg 7.x".to_owned(),
                });
        let _ = self.static_info.set(info.clone());
        info
    }
}

#[derive(Debug)]
struct HardwareSnapshot {
    cpu_pct: f64,
    cpu_source: &'static str,
    total_ram_gb: f64,
    avail_ram_gb: f64,
    used_ram_gb: f64,
    total_ram_mb: f64,
    used_ram_mb: f64,
    ram_pct: f64,
    mem_source: &'static str,
    total_swap_gb: f64,
    used_swap_gb: f64,
    free_swap_gb: f64,
    total_disk_gb: f64,
    free_disk_gb: f64,
    used_disk_gb: f64,
    disk_pct: f64,
    uptime_secs: u64,
    uptime_human: String,
    uptime_scope: &'static str,
}

impl Default for HardwareSnapshot {
    fn default() -> Self {
        Self {
            cpu_pct: 0.0,
            cpu_source: "host",
            total_ram_gb: 0.0,
            avail_ram_gb: 0.0,
            used_ram_gb: 0.0,
            total_ram_mb: 0.0,
            used_ram_mb: 0.0,
            ram_pct: 0.0,
            mem_source: "host",
            total_swap_gb: 0.0,
            used_swap_gb: 0.0,
            free_swap_gb: 0.0,
            total_disk_gb: 0.0,
            free_disk_gb: 0.0,
            used_disk_gb: 0.0,
            disk_pct: 0.0,
            uptime_secs: 0,
            uptime_human: "0h 0m".to_owned(),
            uptime_scope: "host",
        }
    }
}

fn round1(v: f64) -> f64 {
    if v.is_finite() {
        (v * 10.0).round() / 10.0
    } else {
        0.0
    }
}

fn round2(v: f64) -> f64 {
    if v.is_finite() {
        (v * 100.0).round() / 100.0
    } else {
        0.0
    }
}

fn disk_usage_from_disks(disks: &Disks, scratch_dir: &Path) -> (f64, f64) {
    let target = std::fs::canonicalize(scratch_dir).unwrap_or_else(|_| scratch_dir.to_path_buf());
    let mut best_match: Option<(usize, u64, u64)> = None;

    for disk in disks.list() {
        let mount = disk.mount_point();
        if target.starts_with(mount) {
            let depth = mount.as_os_str().len();
            let replace = best_match.is_none_or(|(best_len, _, _)| depth > best_len);
            if replace {
                best_match = Some((depth, disk.total_space(), disk.available_space()));
            }
        }
    }

    if let Some((_, total, avail)) = best_match {
        let gib = 1024.0 * 1024.0 * 1024.0;
        return (total as f64 / gib, avail as f64 / gib);
    }

    // Fallback: pick first disk with non-zero space
    if let Some(first) = disks.list().iter().find(|d| d.total_space() > 0) {
        let gib = 1024.0 * 1024.0 * 1024.0;
        return (
            first.total_space() as f64 / gib,
            first.available_space() as f64 / gib,
        );
    }

    (30.0, 20.0)
}

fn disk_usage_for_path(disks_lock: &Mutex<Disks>, scratch_dir: &Path) -> (f64, f64) {
    match disks_lock.lock() {
        Ok(mut disks) => {
            disks.refresh(false);
            disk_usage_from_disks(&disks, scratch_dir)
        }
        Err(_) => (30.0, 20.0),
    }
}

/// Measure available free disk space in GiB for `scratch_dir` (blocking).
pub fn scratch_free_gb_sync(scratch_dir: &Path) -> f64 {
    let disks = Disks::new_with_refreshed_list();
    disk_usage_from_disks(&disks, scratch_dir).1
}

const CGROUP_V2_ROOT: &str = "/sys/fs/cgroup";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct EffectiveMemory {
    total: u64,
    used: u64,
    avail: u64,
    swap_total: u64,
    swap_used: u64,
    swap_free: u64,
    source: &'static str,
}

fn safe_join_cgroup_rel(base: &Path, rel: &str) -> PathBuf {
    let mut out = base.to_path_buf();
    for seg in rel.trim().trim_start_matches('/').split('/') {
        if !seg.is_empty() && seg != "." && seg != ".." {
            out.push(seg);
        }
    }
    out
}

fn dir_has_any(dir: &Path, files: &[&str]) -> bool {
    files.iter().any(|f| dir.join(f).is_file())
}

fn discover_cgroup_paths(cgroup_fs_root: &Path, proc_self_cgroup: Option<&str>) -> CgroupPaths {
    let mut paths = CgroupPaths::default();
    let v2_markers = ["cpu.stat", "memory.max", "memory.current"];
    let v1_mem_markers = ["memory.limit_in_bytes", "memory.usage_in_bytes"];
    let v1_cpu_markers = ["cpu.cfs_quota_us", "cpu.shares"];
    let v1_cpuacct_markers = ["cpuacct.usage"];

    if let Some(raw) = proc_self_cgroup {
        for line in raw.lines() {
            let mut parts = line.splitn(3, ':');
            let Some(hier) = parts.next() else {
                continue;
            };
            let Some(controllers) = parts.next() else {
                continue;
            };
            let Some(rel) = parts.next() else {
                continue;
            };
            if hier == "0" && controllers.is_empty() {
                let candidate = safe_join_cgroup_rel(cgroup_fs_root, rel);
                if dir_has_any(&candidate, &v2_markers) {
                    paths.v2_dir = Some(candidate);
                } else if dir_has_any(cgroup_fs_root, &v2_markers) {
                    paths.v2_dir = Some(cgroup_fs_root.to_path_buf());
                }
                continue;
            }
            let ctrls: Vec<&str> = controllers
                .split(',')
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .collect();
            if paths.v1_mem_dir.is_none() && ctrls.contains(&"memory") {
                for base in [
                    cgroup_fs_root.join(controllers),
                    cgroup_fs_root.join("memory"),
                ] {
                    let sub = safe_join_cgroup_rel(&base, rel);
                    if dir_has_any(&sub, &v1_mem_markers) {
                        paths.v1_mem_dir = Some(sub);
                        break;
                    }
                    if dir_has_any(&base, &v1_mem_markers) {
                        paths.v1_mem_dir = Some(base);
                        break;
                    }
                }
            }
            if paths.v1_cpu_dir.is_none() && ctrls.contains(&"cpu") {
                for base in [
                    cgroup_fs_root.join(controllers),
                    cgroup_fs_root.join("cpu,cpuacct"),
                    cgroup_fs_root.join("cpu"),
                ] {
                    let sub = safe_join_cgroup_rel(&base, rel);
                    if dir_has_any(&sub, &v1_cpu_markers) {
                        paths.v1_cpu_dir = Some(sub);
                        break;
                    }
                    if dir_has_any(&base, &v1_cpu_markers) {
                        paths.v1_cpu_dir = Some(base);
                        break;
                    }
                }
            }
            if paths.v1_cpuacct_dir.is_none() && ctrls.contains(&"cpuacct") {
                for base in [
                    cgroup_fs_root.join(controllers),
                    cgroup_fs_root.join("cpu,cpuacct"),
                    cgroup_fs_root.join("cpuacct"),
                ] {
                    let sub = safe_join_cgroup_rel(&base, rel);
                    if dir_has_any(&sub, &v1_cpuacct_markers) {
                        paths.v1_cpuacct_dir = Some(sub);
                        break;
                    }
                    if dir_has_any(&base, &v1_cpuacct_markers) {
                        paths.v1_cpuacct_dir = Some(base);
                        break;
                    }
                }
            }
        }
    }

    if paths.v2_dir.is_none() && dir_has_any(cgroup_fs_root, &v2_markers) {
        paths.v2_dir = Some(cgroup_fs_root.to_path_buf());
    }
    if paths.v1_mem_dir.is_none() {
        let mem = cgroup_fs_root.join("memory");
        if dir_has_any(&mem, &v1_mem_markers) {
            paths.v1_mem_dir = Some(mem);
        }
    }
    if paths.v1_cpu_dir.is_none() {
        for name in ["cpu,cpuacct", "cpu"] {
            let candidate = cgroup_fs_root.join(name);
            if dir_has_any(&candidate, &v1_cpu_markers) {
                paths.v1_cpu_dir = Some(candidate);
                break;
            }
        }
    }
    if paths.v1_cpuacct_dir.is_none() {
        for name in ["cpu,cpuacct", "cpuacct"] {
            let candidate = cgroup_fs_root.join(name);
            if dir_has_any(&candidate, &v1_cpuacct_markers) {
                paths.v1_cpuacct_dir = Some(candidate);
                break;
            }
        }
    }
    paths
}

fn discover_live_cgroup_paths() -> CgroupPaths {
    let proc_cg = std::fs::read_to_string("/proc/self/cgroup").ok();
    discover_cgroup_paths(Path::new(CGROUP_V2_ROOT), proc_cg.as_deref())
}

fn parse_cgroup_limit_u64(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("max") {
        return None;
    }
    trimmed.parse::<u64>().ok()
}

fn parse_cgroup_stat_field(raw: &str, key: &str) -> Option<u64> {
    for line in raw.lines() {
        let mut parts = line.split_whitespace();
        if parts.next() == Some(key) {
            return parts.next().and_then(|v| v.parse::<u64>().ok());
        }
    }
    None
}

fn parse_cgroup_cpu_quota_cores(raw: &str, host_cores: usize) -> Option<f64> {
    let mut parts = raw.split_whitespace();
    let quota_str = parts.next()?;
    let period_str = parts.next()?;
    if quota_str.eq_ignore_ascii_case("max") {
        return None;
    }
    let quota = quota_str.parse::<u64>().ok()?;
    let period = period_str.parse::<u64>().ok()?;
    if quota == 0 || period == 0 {
        return None;
    }
    let cores = quota as f64 / period as f64;
    if !cores.is_finite() || cores <= 0.0 {
        return None;
    }
    let cap = (host_cores.max(1)) as f64;
    Some(cores.min(cap))
}

fn read_cgroup_cpu_quota_cores_paths(paths: &CgroupPaths, host_cores: usize) -> Option<f64> {
    if let Some(ref v2) = paths.v2_dir {
        if let Ok(raw) = std::fs::read_to_string(v2.join("cpu.max")) {
            if let Some(cores) = parse_cgroup_cpu_quota_cores(&raw, host_cores) {
                return Some(cores);
            }
        }
    }
    if let Some(ref v1_cpu) = paths.v1_cpu_dir {
        let quota = std::fs::read_to_string(v1_cpu.join("cpu.cfs_quota_us"))
            .ok()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .filter(|&q| q > 0);
        let period = std::fs::read_to_string(v1_cpu.join("cpu.cfs_period_us"))
            .ok()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .filter(|&p| p > 0);
        if let (Some(q), Some(p)) = (quota, period) {
            let cap = (host_cores.max(1)) as f64;
            return Some((q as f64 / p as f64).min(cap));
        }
    }
    None
}

fn read_cgroup_cpu_weight_cores_paths(paths: &CgroupPaths, host_cores: usize) -> Option<f64> {
    let cap = (host_cores.max(1)) as f64;
    if let Some(ref v2) = paths.v2_dir {
        // Kubernetes / runc maps CPU shares (`1024 == 1 vCPU`) to cgroup v2 `cpu.weight`
        // via `weight = 1 + ((shares - 2) * 9999) / 262142`. Default unset weight is 100.
        if let Some(weight) = std::fs::read_to_string(v2.join("cpu.weight"))
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .filter(|&w| (1..=10_000).contains(&w) && w != 100)
        {
            let shares = 2.0 + ((weight.saturating_sub(1)) as f64 * 262_142.0) / 9999.0;
            let est = (shares / 1024.0).clamp(0.1, cap);
            return Some(round2(est));
        }
    }
    if let Some(ref v1_cpu) = paths.v1_cpu_dir {
        if let Some(shares) = std::fs::read_to_string(v1_cpu.join("cpu.shares"))
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .filter(|&sh| sh > 0 && sh != 1024)
        {
            let est = (shares as f64 / 1024.0).clamp(0.1, cap);
            return Some(round2(est));
        }
    }
    None
}

fn parse_proc_self_stat_cpu_usec(raw: &str) -> Option<u64> {
    // `/proc/self/stat`: `<pid> (<comm>) <state> ...`; comm may contain spaces/parens,
    // so slice after the LAST `)` before indexing fields (utime=11, stime=12, cutime=13, cstime=14).
    let after_comm = raw.rsplit_once(')')?.1;
    let fields: Vec<&str> = after_comm.split_whitespace().collect();
    if fields.len() < 15 {
        return None;
    }
    let utime = fields[11].parse::<u64>().ok()?;
    let stime = fields[12].parse::<u64>().ok()?;
    let cutime = fields[13].parse::<u64>().ok().unwrap_or(0);
    let cstime = fields[14].parse::<u64>().ok().unwrap_or(0);
    // Standard Linux USER_HZ = 100 ticks/sec => 10_000 usec per tick.
    Some(
        utime
            .saturating_add(stime)
            .saturating_add(cutime)
            .saturating_add(cstime)
            .saturating_mul(10_000),
    )
}

fn read_container_cpu_usage_usec(
    paths: &CgroupPaths,
    is_container: bool,
) -> Option<(u64, &'static str)> {
    if let Some(ref v2) = paths.v2_dir {
        if let Some(usec) = std::fs::read_to_string(v2.join("cpu.stat"))
            .ok()
            .and_then(|raw| parse_cgroup_stat_field(&raw, "usage_usec"))
        {
            return Some((usec, "cgroup_v2"));
        }
    }
    if let Some(ref v1_acct) = paths.v1_cpuacct_dir {
        if let Some(nsec) = std::fs::read_to_string(v1_acct.join("cpuacct.usage"))
            .ok()
            .and_then(|raw| raw.trim().parse::<u64>().ok())
        {
            return Some((nsec / 1000, "cgroup_v1"));
        }
    }
    if is_container {
        if let Some(usec) = std::fs::read_to_string("/proc/self/stat")
            .ok()
            .and_then(|raw| parse_proc_self_stat_cpu_usec(&raw))
        {
            return Some((usec, "process"));
        }
    }
    None
}

/// Return the effective memory limit in bytes, preferring cgroup v2/v1 caps below host RAM.
pub fn effective_total_memory_bytes(host_total_bytes: u64) -> u64 {
    let paths = discover_live_cgroup_paths();
    effective_total_memory_bytes_paths(&paths, host_total_bytes)
}

fn effective_total_memory_bytes_paths(paths: &CgroupPaths, host_total_bytes: u64) -> u64 {
    let v2_max = paths
        .v2_dir
        .as_deref()
        .and_then(|d| std::fs::read_to_string(d.join("memory.max")).ok())
        .and_then(|raw| parse_cgroup_limit_u64(&raw))
        .filter(|&limit| limit > 0);
    if let Some(limit) = v2_max {
        if host_total_bytes == 0 || limit < host_total_bytes {
            return limit;
        }
    }

    let v1_max = paths
        .v1_mem_dir
        .as_deref()
        .and_then(|d| std::fs::read_to_string(d.join("memory.limit_in_bytes")).ok())
        .and_then(|raw| parse_cgroup_limit_u64(&raw))
        .filter(|&limit| limit > 0 && limit < (1_u64 << 50));
    if let Some(limit) = v1_max {
        if host_total_bytes == 0 || limit < host_total_bytes {
            return limit;
        }
    }

    host_total_bytes
}

fn resolve_effective_memory_paths(
    paths: &CgroupPaths,
    host_total: u64,
    host_avail: u64,
    host_swap_total: u64,
    host_swap_free: u64,
) -> EffectiveMemory {
    if let Some(ref v2) = paths.v2_dir {
        let cgroup_max = std::fs::read_to_string(v2.join("memory.max"))
            .ok()
            .and_then(|raw| parse_cgroup_limit_u64(&raw))
            .filter(|&limit| limit > 0 && (host_total == 0 || limit < host_total));

        if let Some(limit) = cgroup_max {
            if let Some(current) = std::fs::read_to_string(v2.join("memory.current"))
                .ok()
                .and_then(|raw| parse_cgroup_limit_u64(&raw))
            {
                // Match Docker/cAdvisor working-set calculation by subtracting reclaimable inactive_file cache.
                let inactive_file = std::fs::read_to_string(v2.join("memory.stat"))
                    .ok()
                    .and_then(|raw| parse_cgroup_stat_field(&raw, "inactive_file"))
                    .unwrap_or(0);
                let used = current.saturating_sub(inactive_file).min(limit);
                let avail = limit.saturating_sub(used);

                let swap_total = std::fs::read_to_string(v2.join("memory.swap.max"))
                    .ok()
                    .and_then(|raw| parse_cgroup_limit_u64(&raw))
                    .unwrap_or(0);
                let swap_used = if swap_total > 0 {
                    std::fs::read_to_string(v2.join("memory.swap.current"))
                        .ok()
                        .and_then(|raw| parse_cgroup_limit_u64(&raw))
                        .unwrap_or(0)
                        .min(swap_total)
                } else {
                    0
                };
                let swap_free = swap_total.saturating_sub(swap_used);

                return EffectiveMemory {
                    total: limit,
                    used,
                    avail,
                    swap_total,
                    swap_used,
                    swap_free,
                    source: "cgroup_v2",
                };
            }
        }
    }

    if let Some(ref v1_mem) = paths.v1_mem_dir {
        let cgroup_max = std::fs::read_to_string(v1_mem.join("memory.limit_in_bytes"))
            .ok()
            .and_then(|raw| parse_cgroup_limit_u64(&raw))
            .filter(|&limit| {
                limit > 0 && limit < (1_u64 << 50) && (host_total == 0 || limit < host_total)
            });

        if let Some(limit) = cgroup_max {
            if let Some(current) = std::fs::read_to_string(v1_mem.join("memory.usage_in_bytes"))
                .ok()
                .and_then(|raw| parse_cgroup_limit_u64(&raw))
            {
                let stat_raw = std::fs::read_to_string(v1_mem.join("memory.stat")).ok();
                let inactive_file = stat_raw
                    .as_deref()
                    .and_then(|raw| {
                        parse_cgroup_stat_field(raw, "total_inactive_file")
                            .or_else(|| parse_cgroup_stat_field(raw, "inactive_file"))
                    })
                    .unwrap_or(0);
                let used = current.saturating_sub(inactive_file).min(limit);
                let avail = limit.saturating_sub(used);

                let memsw_limit =
                    std::fs::read_to_string(v1_mem.join("memory.memsw.limit_in_bytes"))
                        .ok()
                        .and_then(|raw| parse_cgroup_limit_u64(&raw))
                        .filter(|&m| m > limit && m < (1_u64 << 50));
                let swap_total = memsw_limit.map_or(0, |m| m.saturating_sub(limit));
                let swap_used = if swap_total > 0 {
                    std::fs::read_to_string(v1_mem.join("memory.memsw.usage_in_bytes"))
                        .ok()
                        .and_then(|raw| parse_cgroup_limit_u64(&raw))
                        .map_or(0, |u| u.saturating_sub(current).min(swap_total))
                } else {
                    0
                };
                let swap_free = swap_total.saturating_sub(swap_used);

                return EffectiveMemory {
                    total: limit,
                    used,
                    avail,
                    swap_total,
                    swap_used,
                    swap_free,
                    source: "cgroup_v1",
                };
            }
        }
    }

    let used = host_total.saturating_sub(host_avail);
    let swap_used = host_swap_total.saturating_sub(host_swap_free);
    EffectiveMemory {
        total: host_total,
        used,
        avail: host_avail,
        swap_total: host_swap_total,
        swap_used,
        swap_free: host_swap_free,
        source: "host",
    }
}

fn sample_cpu_pct(
    cgroup_cpu_lock: &Mutex<CgroupCpuSampler>,
    sys: &System,
    paths: &CgroupPaths,
    is_container: bool,
) -> (f64, &'static str) {
    let host_cores = sys.cpus().len().max(1);
    if let Ok(mut sampler) = cgroup_cpu_lock.lock() {
        if let Some((cg_pct, source)) =
            sampler.sample_at(paths, Instant::now(), host_cores, is_container)
        {
            return (cg_pct, source);
        }
    }
    (f64::from(sys.global_cpu_usage()).clamp(0.0, 100.0), "host")
}

fn sample_telemetry_sync(
    sys_lock: &Mutex<System>,
    disks_lock: &Mutex<Disks>,
    cgroup_cpu_lock: &Mutex<CgroupCpuSampler>,
    paths: &CgroupPaths,
    is_container: bool,
    scratch_dir: &Path,
) -> SystemTelemetry {
    let (cpu, mem) = match sys_lock.lock() {
        Ok(mut sys) => {
            sys.refresh_cpu_usage();
            sys.refresh_memory();
            let (cpu_pct, _) = sample_cpu_pct(cgroup_cpu_lock, &sys, paths, is_container);
            let eff_mem = resolve_effective_memory_paths(
                paths,
                sys.total_memory(),
                sys.available_memory(),
                sys.total_swap(),
                sys.free_swap(),
            );
            let mem_pct = if eff_mem.total > 0 {
                ((eff_mem.used as f64 / eff_mem.total as f64) * 100.0).clamp(0.0, 100.0)
            } else {
                0.0
            };
            (round1(cpu_pct), round1(mem_pct))
        }
        Err(_) => (0.0, 0.0),
    };

    let (_, free_gb) = disk_usage_for_path(disks_lock, scratch_dir);
    SystemTelemetry {
        cpu,
        mem,
        disk_free: round1(free_gb),
    }
}

fn sample_full_snapshot_sync(
    sys_lock: &Mutex<System>,
    disks_lock: &Mutex<Disks>,
    cgroup_cpu_lock: &Mutex<CgroupCpuSampler>,
    paths: &CgroupPaths,
    is_container: bool,
    started_at: Instant,
    scratch_dir: &Path,
) -> HardwareSnapshot {
    let gib = 1024.0 * 1024.0 * 1024.0;
    let mib = 1024.0 * 1024.0;
    let mut snap = HardwareSnapshot::default();

    if let Ok(mut sys) = sys_lock.lock() {
        sys.refresh_cpu_usage();
        sys.refresh_memory();
        let (cpu_pct, cpu_source) = sample_cpu_pct(cgroup_cpu_lock, &sys, paths, is_container);
        snap.cpu_pct = round1(cpu_pct);
        snap.cpu_source = cpu_source;

        let eff_mem = resolve_effective_memory_paths(
            paths,
            sys.total_memory(),
            sys.available_memory(),
            sys.total_swap(),
            sys.free_swap(),
        );
        snap.total_ram_gb = round2(eff_mem.total as f64 / gib);
        snap.avail_ram_gb = round2(eff_mem.avail as f64 / gib);
        snap.used_ram_gb = round2(eff_mem.used as f64 / gib);
        snap.total_ram_mb = round1(eff_mem.total as f64 / mib);
        snap.used_ram_mb = round1(eff_mem.used as f64 / mib);
        snap.mem_source = eff_mem.source;
        snap.ram_pct = if eff_mem.total > 0 {
            round1((eff_mem.used as f64 / eff_mem.total as f64) * 100.0)
        } else {
            0.0
        };

        snap.total_swap_gb = round2(eff_mem.swap_total as f64 / gib);
        snap.free_swap_gb = round2(eff_mem.swap_free as f64 / gib);
        snap.used_swap_gb = round2(eff_mem.swap_used as f64 / gib);
    }

    let (total_disk, free_disk) = disk_usage_for_path(disks_lock, scratch_dir);
    snap.total_disk_gb = round2(total_disk);
    snap.free_disk_gb = round2(free_disk);
    snap.used_disk_gb = round2((total_disk - free_disk).max(0.0));
    snap.disk_pct = if total_disk > 0.0 {
        round1((snap.used_disk_gb / total_disk) * 100.0)
    } else {
        0.0
    };

    if is_container {
        let secs = started_at.elapsed().as_secs();
        snap.uptime_secs = secs;
        snap.uptime_human = format_uptime(secs);
        snap.uptime_scope = "worker";
    } else {
        let (uptime_secs, uptime_human) = read_host_uptime();
        snap.uptime_secs = uptime_secs;
        snap.uptime_human = uptime_human;
        snap.uptime_scope = "host";
    }
    snap
}

fn detect_is_container(paths: &CgroupPaths) -> bool {
    let has_v2_cap = paths.v2_dir.as_deref().is_some_and(|d| {
        std::fs::read_to_string(d.join("memory.max"))
            .ok()
            .and_then(|raw| parse_cgroup_limit_u64(&raw))
            .is_some()
    });
    let has_v1_cap = paths.v1_mem_dir.as_deref().is_some_and(|d| {
        std::fs::read_to_string(d.join("memory.limit_in_bytes"))
            .ok()
            .and_then(|raw| parse_cgroup_limit_u64(&raw))
            .is_some_and(|limit| limit > 0 && limit < (1_u64 << 50))
    });
    let has_cpu_cap = read_cgroup_cpu_quota_cores_paths(paths, usize::MAX).is_some();
    let is_proot = std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|raw| parse_cgroup_stat_field(&raw, "TracerPid:"))
        .is_some_and(|pid| pid > 0);
    let has_paas_env = [
        "KUBERNETES_SERVICE_HOST",
        "NORTHFLANK_PROJECT_ID",
        "KOYEB_APP_NAME",
        "RENDER",
        "RAILWAY_ENVIRONMENT",
        "SPACE_ID",
        "CODESPACES",
        "COLAB_RELEASE_TAG",
        "KAGGLE_KERNEL_RUN_TYPE",
        "P_SERVER_UUID",
    ]
    .iter()
    .any(|k| std::env::var_os(k).is_some());

    Path::new("/.dockerenv").exists()
        || Path::new("/run/.containerenv").exists()
        || has_v2_cap
        || has_v1_cap
        || has_cpu_cap
        || is_proot
        || has_paas_env
}

fn detect_cloud_provider<F>(
    kernel_ver: &str,
    hostname: &str,
    has_home_container: bool,
    env_present: F,
) -> &'static str
where
    F: Fn(&str) -> bool,
{
    let hl = hostname.to_ascii_lowercase();
    let kl = kernel_ver.to_ascii_lowercase();

    if env_present("NORTHFLANK_PROJECT_ID")
        || env_present("NORTHFLANK_SERVICE_ID")
        || hl.starts_with("northflank-")
        || hl.contains("northflank")
    {
        return "Northflank PaaS";
    }
    if env_present("KOYEB_APP_NAME") || env_present("KOYEB_SERVICE_NAME") || hl.contains("koyeb") {
        return "Koyeb PaaS";
    }
    if env_present("RENDER") || env_present("RENDER_SERVICE_ID") {
        return "Render PaaS";
    }
    if env_present("RAILWAY_ENVIRONMENT") || env_present("RAILWAY_PROJECT_ID") {
        return "Railway PaaS";
    }
    if env_present("SPACE_ID") || env_present("HF_SPACE_ID") {
        return "Hugging Face Spaces";
    }
    if env_present("COLAB_RELEASE_TAG") || env_present("COLAB_GPU") {
        return "Google Colab";
    }
    if env_present("KAGGLE_KERNEL_RUN_TYPE") || env_present("KAGGLE_URL_BASE") {
        return "Kaggle Notebook";
    }
    if env_present("CODESPACES") || env_present("CODESPACE_NAME") {
        return "GitHub Codespaces";
    }
    if env_present("P_SERVER_UUID") || env_present("PTERODACTYL_SERVER_UUID") || has_home_container
    {
        return "Pterodactyl Container";
    }
    if kl.contains("oracle") {
        "Oracle Cloud"
    } else if kl.contains("gcp") {
        "Google Cloud (GCP)"
    } else if kl.contains("aws") {
        "AWS EC2"
    } else if kl.contains("azure") {
        "Microsoft Azure"
    } else if kl.contains("wsl") || kl.contains("microsoft") {
        "Windows WSL"
    } else {
        "Cloud VPS"
    }
}

fn build_static_host_info(ffmpeg_ver: String, paths: &CgroupPaths) -> StaticHostInfo {
    let kernel_ver = System::kernel_version().unwrap_or_else(|| "N/A".to_owned());
    let hostname = System::host_name().unwrap_or_default();
    let kl = kernel_ver.to_ascii_lowercase();

    let cloud_provider = detect_cloud_provider(
        &kernel_ver,
        &hostname,
        Path::new("/home/container").is_dir(),
        |key| std::env::var_os(key).is_some(),
    )
    .to_owned();

    let mut host_distro = if kl.contains("oracle") || kl.contains("gcp") {
        "Ubuntu 22.04 LTS".to_owned()
    } else {
        System::long_os_version().unwrap_or_else(|| std::env::consts::OS.to_owned())
    };

    if let Ok(proc_ver) = std::fs::read_to_string("/proc/version") {
        if proc_ver.contains("Ubuntu") {
            host_distro = if proc_ver.contains("22.04") {
                "Ubuntu 22.04.5 LTS".to_owned()
            } else if proc_ver.contains("24.04") {
                "Ubuntu 24.04 LTS".to_owned()
            } else if proc_ver.contains("20.04") {
                "Ubuntu 20.04 LTS".to_owned()
            } else {
                "Ubuntu Linux".to_owned()
            };
        } else if proc_ver.contains("Debian") {
            host_distro = "Debian Linux".to_owned();
        }
    }

    let is_proot = std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|raw| parse_cgroup_stat_field(&raw, "TracerPid:"))
        .is_some_and(|pid| pid > 0);
    let is_container = detect_is_container(paths);
    let container_env = if std::env::var_os("KUBERNETES_SERVICE_HOST").is_some() {
        "Kubernetes Pod"
    } else if Path::new("/.dockerenv").exists() {
        "Docker Container"
    } else if Path::new("/run/.containerenv").exists() {
        "OCI Container"
    } else if is_proot {
        "Container (proot)"
    } else if is_container {
        "Container (cgroup)"
    } else {
        "VPS Native"
    }
    .to_owned();

    let cpu_model = detect_cpu_model();
    let avail_cores = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(1);
    let cpu_quota_cores = read_cgroup_cpu_quota_cores_paths(paths, avail_cores)
        .or_else(|| {
            if is_container {
                read_cgroup_cpu_weight_cores_paths(paths, avail_cores)
            } else {
                None
            }
        })
        .map(round2);
    let cpu_cores = cpu_quota_cores
        .map(|q| (q.ceil() as usize).max(1))
        .map_or(avail_cores, |q| q.min(avail_cores));

    StaticHostInfo {
        cpu_model,
        cpu_cores,
        cpu_quota_cores,
        cpu_arch: std::env::consts::ARCH.to_owned(),
        kernel_ver,
        cloud_provider,
        host_distro,
        is_container,
        container_env,
        ffmpeg_ver,
    }
}

fn detect_cpu_model() -> String {
    if let Ok(cpuinfo) = std::fs::read_to_string("/proc/cpuinfo") {
        for line in cpuinfo.lines() {
            if line.trim_start().starts_with("model name") {
                if let Some((_, val)) = line.split_once(':') {
                    let trimmed = val.trim();
                    if !trimmed.is_empty() {
                        return trimmed.to_owned();
                    }
                }
            }
        }
    }
    let sys =
        System::new_with_specifics(RefreshKind::nothing().with_cpu(CpuRefreshKind::everything()));
    if let Some(cpu) = sys.cpus().first() {
        let brand = cpu.brand().trim();
        if !brand.is_empty() {
            return brand.to_owned();
        }
    }
    "Virtual CPU".to_owned()
}

async fn detect_ffmpeg_version() -> String {
    let fut = Command::new("ffmpeg").arg("-version").output();
    if let Ok(Ok(output)) = timeout(Duration::from_secs(2), fut).await {
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            if let Some(first_line) = stdout.lines().next() {
                let trimmed = first_line.trim();
                if !trimmed.is_empty() {
                    return trimmed.chars().take(50).collect();
                }
            }
        }
    }
    "ffmpeg 7.x".to_owned()
}

/// Format host uptime seconds into human-readable string matching Python parity.
pub fn format_uptime(uptime_secs: u64) -> String {
    let weeks = uptime_secs / (86_400 * 7);
    let rem_days = (uptime_secs % (86_400 * 7)) / 86_400;
    let days = uptime_secs / 86_400;
    let hrs = (uptime_secs % 86_400) / 3_600;
    let mins = (uptime_secs % 3_600) / 60;
    if weeks > 0 {
        format!("{weeks}w {rem_days}d {hrs}h")
    } else if days > 0 {
        format!("{days}d {hrs}h {mins}m")
    } else {
        format!("{hrs}h {mins}m")
    }
}

fn read_host_uptime() -> (u64, String) {
    let secs = System::uptime();
    if secs == 0 {
        return (0, "N/A".to_owned());
    }
    (secs, format_uptime(secs))
}

/// Detect geographic metadata using ONLY the clean unauthenticated `public_client`.
async fn fetch_geo_once(public_client: &reqwest::Client, region: &str) -> GeoInfo {
    // 1. GCP Compute metadata (Linux cloud VPS only; avoids DNS timeout on desktop dev hosts)
    #[cfg(target_os = "linux")]
    if let Ok(resp) = public_client
        .get("http://metadata.google.internal/computeMetadata/v1/instance/zone")
        .header("Metadata-Flavor", "Google")
        .timeout(Duration::from_secs(1))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(text) = read_bounded_text(resp, 4096).await {
                let zone = text
                    .trim()
                    .rsplit('/')
                    .next()
                    .unwrap_or_default()
                    .to_owned();
                if zone.contains("asia-southeast1") {
                    return GeoInfo {
                        country: "Singapore".to_owned(),
                        country_code: "SG".to_owned(),
                        city: "Singapore".to_owned(),
                        ip: None,
                        isp: "Google Cloud".to_owned(),
                        zone: Some(zone),
                    };
                }
                if zone.contains("us-") {
                    return GeoInfo {
                        country: "United States".to_owned(),
                        country_code: "US".to_owned(),
                        city: "USA".to_owned(),
                        ip: None,
                        isp: "Google Cloud".to_owned(),
                        zone: Some(zone),
                    };
                }
                if zone.contains("europe-") {
                    return GeoInfo {
                        country: "Europe".to_owned(),
                        country_code: "EU".to_owned(),
                        city: "Europe".to_owned(),
                        ip: None,
                        isp: "Google Cloud".to_owned(),
                        zone: Some(zone),
                    };
                }
            }
        }
    }

    // 2. Public Geo-IP fallback endpoints (2.5s timeout each)
    if let Ok(resp) = public_client
        .get("https://ifconfig.co/json")
        .header("User-Agent", "curl/7.81.0")
        .timeout(Duration::from_millis(2500))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(body) = read_bounded_text(resp, MAX_JSON_BODY_BYTES).await {
                if let Ok(data) = serde_json::from_str::<Value>(&body) {
                    if let Some(code) = data.get("country_iso").and_then(Value::as_str) {
                        return GeoInfo {
                            country: data
                                .get("country")
                                .and_then(Value::as_str)
                                .unwrap_or("Unknown")
                                .to_owned(),
                            country_code: code.to_owned(),
                            city: data
                                .get("city")
                                .and_then(Value::as_str)
                                .unwrap_or("Cloud")
                                .to_owned(),
                            ip: data.get("ip").and_then(Value::as_str).map(str::to_owned),
                            isp: data
                                .get("asn_org")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .unwrap_or("Cloud VPS")
                                .to_owned(),
                            zone: None,
                        };
                    }
                }
            }
        }
    }

    if let Ok(resp) = public_client
        .get("https://ipwho.is/")
        .header("User-Agent", "curl/7.81.0")
        .timeout(Duration::from_millis(2500))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(body) = read_bounded_text(resp, MAX_JSON_BODY_BYTES).await {
                if let Ok(data) = serde_json::from_str::<Value>(&body) {
                    if data.get("success").and_then(Value::as_bool) == Some(true) {
                        let conn = data.get("connection");
                        let isp = conn
                            .and_then(|c| c.get("isp").and_then(Value::as_str))
                            .filter(|s| !s.is_empty())
                            .or_else(|| {
                                conn.and_then(|c| c.get("org").and_then(Value::as_str))
                                    .filter(|s| !s.is_empty())
                            })
                            .unwrap_or("Cloud VPS")
                            .to_owned();
                        return GeoInfo {
                            country: data
                                .get("country")
                                .and_then(Value::as_str)
                                .unwrap_or("Unknown")
                                .to_owned(),
                            country_code: data
                                .get("country_code")
                                .and_then(Value::as_str)
                                .unwrap_or(&region.to_ascii_uppercase())
                                .to_owned(),
                            city: data
                                .get("city")
                                .and_then(Value::as_str)
                                .unwrap_or("Cloud")
                                .to_owned(),
                            ip: data.get("ip").and_then(Value::as_str).map(str::to_owned),
                            isp,
                            zone: None,
                        };
                    }
                }
            }
        }
    }

    GeoInfo {
        country: "Unknown".to_owned(),
        country_code: region.to_ascii_uppercase(),
        city: "Cloud".to_owned(),
        ip: None,
        isp: "Cloud VPS".to_owned(),
        zone: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uptime_formatting_matches_expected_tiers() {
        assert_eq!(format_uptime(3660), "1h 1m");
        assert_eq!(format_uptime(90_060), "1d 1h 1m");
        assert_eq!(format_uptime(86_400 * 10 + 7_200), "1w 3d 2h");
    }

    #[tokio::test]
    async fn sample_telemetry_returns_valid_bounds() {
        let collector = TelemetryCollector::new();
        let dir = tempfile::tempdir().expect("tempdir");
        let t = collector.sample_telemetry(dir.path()).await;
        assert!((0.0..=100.0).contains(&t.cpu));
        assert!((0.0..=100.0).contains(&t.mem));
        assert!(t.disk_free >= 0.0);
    }

    #[test]
    fn cgroup_v2_memory_overrides_host_when_capped_and_subtracts_inactive_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let limit = 6_764_572_672_u64; // 6.30 GiB container cap
        let current = 100_000_000_u64;
        let inactive_file = 20_000_000_u64;
        std::fs::write(dir.path().join("memory.max"), format!("{limit}\n")).expect("write max");
        std::fs::write(dir.path().join("memory.current"), format!("{current}\n"))
            .expect("write current");
        std::fs::write(
            dir.path().join("memory.stat"),
            format!("anon 80000000\ninactive_file {inactive_file}\n"),
        )
        .expect("write stat");
        std::fs::write(dir.path().join("memory.swap.max"), "max\n").expect("write swap max");

        let host_total = 128 * 1024 * 1024 * 1024_u64;
        let host_avail = 40 * 1024 * 1024 * 1024_u64;
        let host_swap = 512 * 1024 * 1024 * 1024_u64;
        let paths = discover_cgroup_paths(dir.path(), None);

        let mem =
            resolve_effective_memory_paths(&paths, host_total, host_avail, host_swap, host_swap);
        assert_eq!(mem.total, limit);
        assert_eq!(mem.used, 80_000_000);
        assert_eq!(mem.avail, limit - 80_000_000);
        assert_eq!(mem.swap_total, 0);
        assert_eq!(mem.source, "cgroup_v2");
        assert_eq!(
            effective_total_memory_bytes_paths(&paths, host_total),
            limit
        );
    }

    #[test]
    fn cgroup_v2_memory_falls_back_to_host_when_unbounded_or_missing() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("memory.max"), "max\n").expect("write max");

        let host_total = 4 * 1024 * 1024 * 1024_u64;
        let host_avail = 2 * 1024 * 1024 * 1024_u64;
        let host_swap = 2 * 1024 * 1024 * 1024_u64;
        let host_swap_free = 1024 * 1024 * 1024_u64;
        let paths = discover_cgroup_paths(dir.path(), None);

        let mem = resolve_effective_memory_paths(
            &paths,
            host_total,
            host_avail,
            host_swap,
            host_swap_free,
        );
        assert_eq!(mem.total, host_total);
        assert_eq!(mem.used, host_total - host_avail);
        assert_eq!(mem.avail, host_avail);
        assert_eq!(mem.swap_total, host_swap);
        assert_eq!(mem.swap_used, host_swap - host_swap_free);
        assert_eq!(mem.source, "host");
    }

    #[test]
    fn cgroup_v2_cpu_sampler_computes_quota_delta_and_smooths_rapid_polls() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("cpu.max"), "200000 100000\n").expect("write cpu.max");
        std::fs::write(
            dir.path().join("cpu.stat"),
            "usage_usec 10000000\nuser_usec 6000000\nsystem_usec 4000000\n",
        )
        .expect("write cpu.stat");
        let paths = discover_cgroup_paths(dir.path(), None);

        let t0 = Instant::now();
        let mut sampler = CgroupCpuSampler::default();
        assert_eq!(
            sampler.sample_at(&paths, t0, 80, true),
            Some((0.0, "cgroup_v2"))
        );

        // 10s wall time on 2.0 vCPU quota = 20_000_000 usec capacity; 5_000_000 usec used = 25.0%
        std::fs::write(dir.path().join("cpu.stat"), "usage_usec 15000000\n")
            .expect("update cpu.stat");
        let t1 = t0 + Duration::from_secs(10);
        let (pct, src) = sampler
            .sample_at(&paths, t1, 80, true)
            .expect("cgroup cpu reading");
        assert_eq!(src, "cgroup_v2");
        assert!((pct - 25.0).abs() < 0.01);

        // Rapid follow-up (<0.5s) reuses smooth 25.0% instead of dropping to 0%
        let t2 = t1 + Duration::from_millis(50);
        let (smooth, _) = sampler
            .sample_at(&paths, t2, 80, true)
            .expect("smooth reading");
        assert!((smooth - 25.0).abs() < 0.01);

        // On non-container VPS hosts, unlimited quota falls back to None (host sysinfo)
        std::fs::write(dir.path().join("cpu.max"), "max 100000\n").expect("write max");
        assert_eq!(
            sampler.sample_at(&paths, t1 + Duration::from_secs(20), 80, false),
            None
        );

        // Inside a burstable container (e.g. Northflank cpu.max=max, cpu.weight=8 ≈ 0.2 vCPU),
        // sampler MUST keep using container cpu.stat instead of leaking host VM CPU!
        std::fs::write(dir.path().join("cpu.weight"), "8\n").expect("write weight");
        std::fs::write(dir.path().join("cpu.stat"), "usage_usec 15200000\n")
            .expect("update cpu.stat");
        let (burstable_pct, burstable_src) = sampler
            .sample_at(&paths, t1 + Duration::from_secs(10), 80, true)
            .expect("burstable container cpu reading");
        assert_eq!(burstable_src, "cgroup_v2");
        // 200_000 usec over 10s wall on ~0.18 vCPU => ~11% (isolated container usage, not host)
        assert!(burstable_pct > 5.0 && burstable_pct < 20.0);
    }

    #[test]
    fn cgroup_v1_memory_and_cpu_work_for_colab_and_legacy_containers() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mem_sub = dir.path().join("memory/docker/abc123");
        let cpu_sub = dir.path().join("cpu,cpuacct/docker/abc123");
        std::fs::create_dir_all(&mem_sub).expect("mkdir mem");
        std::fs::create_dir_all(&cpu_sub).expect("mkdir cpu");

        let limit = 512 * 1024 * 1024_u64;
        std::fs::write(mem_sub.join("memory.limit_in_bytes"), format!("{limit}\n"))
            .expect("write v1 limit");
        std::fs::write(mem_sub.join("memory.usage_in_bytes"), "20000000\n")
            .expect("write v1 usage");
        std::fs::write(mem_sub.join("memory.stat"), "total_inactive_file 5000000\n")
            .expect("write v1 stat");
        std::fs::write(cpu_sub.join("cpu.cfs_quota_us"), "50000\n").expect("write v1 quota");
        std::fs::write(cpu_sub.join("cpu.cfs_period_us"), "100000\n").expect("write v1 period");
        std::fs::write(cpu_sub.join("cpuacct.usage"), "1000000000\n").expect("write cpuacct");

        let proc_cg = "8:memory:/docker/abc123\n5:cpu,cpuacct:/docker/abc123\n";
        let paths = discover_cgroup_paths(dir.path(), Some(proc_cg));
        assert!(paths.v1_mem_dir.is_some());
        assert!(paths.v1_cpu_dir.is_some());
        assert!(paths.v1_cpuacct_dir.is_some());

        let host_total = 32 * 1024 * 1024 * 1024_u64;
        let mem = resolve_effective_memory_paths(&paths, host_total, host_total / 2, 0, 0);
        assert_eq!(mem.source, "cgroup_v1");
        assert_eq!(mem.total, limit);
        assert_eq!(mem.used, 15_000_000);
        assert_eq!(
            effective_total_memory_bytes_paths(&paths, host_total),
            limit
        );

        let t0 = Instant::now();
        let mut sampler = CgroupCpuSampler::default();
        assert_eq!(
            sampler.sample_at(&paths, t0, 16, true),
            Some((0.0, "cgroup_v1"))
        );
        // +1_000_000_000 ns (1.0s CPU) over 10s wall on 0.5 vCPU (5.0s capacity) = 20.0%
        std::fs::write(cpu_sub.join("cpuacct.usage"), "2000000000\n").expect("update cpuacct");
        let (pct, src) = sampler
            .sample_at(&paths, t0 + Duration::from_secs(10), 16, true)
            .expect("v1 cpu reading");
        assert_eq!(src, "cgroup_v1");
        assert!((pct - 20.0).abs() < 0.01);
    }

    #[test]
    fn proc_self_stat_parser_handles_parens_in_comm() {
        let sample =
            "42 (edge (worker) 1) S 1 42 42 0 -1 4194304 10 0 0 0 150 50 20 10 20 0 4 0 100";
        // (150 + 50 + 20 + 10) ticks * 10_000 usec = 2_300_000 usec
        assert_eq!(parse_proc_self_stat_cpu_usec(sample), Some(2_300_000));
    }

    #[test]
    fn detect_cloud_provider_identifies_all_supported_platforms() {
        assert_eq!(
            detect_cloud_provider("6.8.0", "northflank-node-2-abc", false, |_| false),
            "Northflank PaaS"
        );
        assert_eq!(
            detect_cloud_provider("6.8.0", "pod-1", false, |k| k == "KOYEB_APP_NAME"),
            "Koyeb PaaS"
        );
        assert_eq!(
            detect_cloud_provider("6.8.0", "hf", false, |k| k == "SPACE_ID"),
            "Hugging Face Spaces"
        );
        assert_eq!(
            detect_cloud_provider("6.8.0", "colab", false, |k| k == "COLAB_RELEASE_TAG"),
            "Google Colab"
        );
        assert_eq!(
            detect_cloud_provider("6.8.0", "codespace", false, |k| k == "CODESPACES"),
            "GitHub Codespaces"
        );
        assert_eq!(
            detect_cloud_provider("6.8.0", "bfb92b18", true, |_| false),
            "Pterodactyl Container"
        );
        assert_eq!(
            detect_cloud_provider("6.8.0-1015-aws", "ip-10-0-0-1", false, |_| false),
            "AWS EC2"
        );
    }
}
