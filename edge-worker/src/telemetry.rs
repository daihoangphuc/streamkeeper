//! Host hardware, OS, runtime, and Geo-IP telemetry collector.
//!
//! Static host specifications (CPU model/cores, OS distro, FFmpeg version, Geo IP)
//! are discovered once per process so 10s/60s heartbeats stay ultra-fast and never
//! stall the Tokio async event loop.

use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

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
    cpu_arch: String,
    kernel_ver: String,
    cloud_provider: String,
    host_distro: String,
    is_container: bool,
    container_env: String,
    ffmpeg_ver: String,
}

/// Stateful telemetry collector keeping a single `sysinfo::System` and `Disks`
/// instance for accurate CPU/disk deltas without per-tick heap churn.
pub struct TelemetryCollector {
    sys: Arc<Mutex<System>>,
    disks: Arc<Mutex<Disks>>,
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
        Self {
            sys: Arc::new(Mutex::new(sys)),
            disks: Arc::new(Mutex::new(disks)),
            static_info: OnceLock::new(),
            geo_info: OnceCell::new(),
        }
    }

    /// Return dynamic CPU %, RAM %, and free scratch disk GB offloaded to a blocking thread.
    pub async fn sample_telemetry(&self, scratch_dir: &Path) -> SystemTelemetry {
        let sys = Arc::clone(&self.sys);
        let disks = Arc::clone(&self.disks);
        let scratch = scratch_dir.to_path_buf();
        tokio::task::spawn_blocking(move || sample_telemetry_sync(&sys, &disks, &scratch))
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
        let scratch = scratch_dir.to_path_buf();
        let snap =
            tokio::task::spawn_blocking(move || sample_full_snapshot_sync(&sys, &disks, &scratch))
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
                "logical_cores": static_info.cpu_cores,
                "threads": static_info.cpu_cores,
                "architecture": static_info.cpu_arch,
                "arch": static_info.cpu_arch,
                "cpu_percent": snap.cpu_pct,
            },
            "memory": {
                "total_gb": snap.total_ram_gb,
                "available_gb": snap.avail_ram_gb,
                "used_gb": snap.used_ram_gb,
                "percent": snap.ram_pct,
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
        let info = tokio::task::spawn_blocking(move || build_static_host_info(ffmpeg_ver))
            .await
            .unwrap_or_else(|_| StaticHostInfo {
                cpu_model: "Virtual CPU".to_owned(),
                cpu_cores: 1,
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

#[derive(Debug, Default)]
struct HardwareSnapshot {
    cpu_pct: f64,
    total_ram_gb: f64,
    avail_ram_gb: f64,
    used_ram_gb: f64,
    ram_pct: f64,
    total_swap_gb: f64,
    used_swap_gb: f64,
    free_swap_gb: f64,
    total_disk_gb: f64,
    free_disk_gb: f64,
    used_disk_gb: f64,
    disk_pct: f64,
    uptime_secs: u64,
    uptime_human: String,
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

fn sample_telemetry_sync(
    sys_lock: &Mutex<System>,
    disks_lock: &Mutex<Disks>,
    scratch_dir: &Path,
) -> SystemTelemetry {
    let (cpu, mem) = match sys_lock.lock() {
        Ok(mut sys) => {
            sys.refresh_cpu_usage();
            sys.refresh_memory();
            let cpu_pct = f64::from(sys.global_cpu_usage()).clamp(0.0, 100.0);
            let total = sys.total_memory();
            let avail = sys.available_memory();
            let mem_pct = if total > 0 {
                let used = total.saturating_sub(avail);
                ((used as f64 / total as f64) * 100.0).clamp(0.0, 100.0)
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
    scratch_dir: &Path,
) -> HardwareSnapshot {
    let gib = 1024.0 * 1024.0 * 1024.0;
    let mut snap = HardwareSnapshot::default();

    if let Ok(mut sys) = sys_lock.lock() {
        sys.refresh_cpu_usage();
        sys.refresh_memory();
        snap.cpu_pct = round1(f64::from(sys.global_cpu_usage()).clamp(0.0, 100.0));

        let total_mem = sys.total_memory();
        let avail_mem = sys.available_memory();
        let used_mem = total_mem.saturating_sub(avail_mem);
        snap.total_ram_gb = round2(total_mem as f64 / gib);
        snap.avail_ram_gb = round2(avail_mem as f64 / gib);
        snap.used_ram_gb = round2(used_mem as f64 / gib);
        snap.ram_pct = if total_mem > 0 {
            round1((used_mem as f64 / total_mem as f64) * 100.0)
        } else {
            0.0
        };

        let total_swap = sys.total_swap();
        let free_swap = sys.free_swap();
        let used_swap = total_swap.saturating_sub(free_swap);
        snap.total_swap_gb = round2(total_swap as f64 / gib);
        snap.free_swap_gb = round2(free_swap as f64 / gib);
        snap.used_swap_gb = round2(used_swap as f64 / gib);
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

    let (uptime_secs, uptime_human) = read_host_uptime();
    snap.uptime_secs = uptime_secs;
    snap.uptime_human = uptime_human;
    snap
}

fn build_static_host_info(ffmpeg_ver: String) -> StaticHostInfo {
    let kernel_ver = System::kernel_version().unwrap_or_else(|| "N/A".to_owned());
    let kl = kernel_ver.to_ascii_lowercase();

    let cloud_provider = if kl.contains("oracle") {
        "Oracle Cloud"
    } else if kl.contains("gcp") {
        "Google Cloud (GCP)"
    } else if kl.contains("aws") {
        "AWS EC2"
    } else if kl.contains("azure") {
        "Microsoft Azure"
    } else {
        "Cloud VPS"
    }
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

    let is_container = Path::new("/.dockerenv").exists();
    let container_env = if is_container {
        "Docker Container"
    } else {
        "VPS Native"
    }
    .to_owned();

    let cpu_model = detect_cpu_model();
    let cpu_cores = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(1);

    StaticHostInfo {
        cpu_model,
        cpu_cores,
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
}
