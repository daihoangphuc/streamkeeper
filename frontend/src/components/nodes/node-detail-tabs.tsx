import { useEffect, useState } from "react";
import {
  Activity,
  Box,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Globe,
  HardDrive,
  Layers,
  Radio,
  RefreshCw,
  Sliders,
  Terminal,
} from "lucide-react";

import { fmtBytes, fmtDuration, fmtUptime } from "@/lib/format";
import type { WorkerNodeDetailWithInfo, WorkerNodeWithInfo } from "@/lib/api-types";
import { Button } from "@/components/ui/button";

export function NodeSystemTab({
  node,
  nodeDetail,
  isVi,
  regBadge,
}: {
  node: WorkerNodeWithInfo;
  nodeDetail?: WorkerNodeDetailWithInfo;
  isVi: boolean;
  regBadge: { flag: string; label: string };
}) {
  const sysInfo = nodeDetail?.system_info || node.system_info;
  const cpu = sysInfo?.cpu;
  const mem = sysInfo?.memory;
  const disk = sysInfo?.disk;
  const os = sysInfo?.os;
  const runtime = sysInfo?.runtime;
  const geo = sysInfo?.geo;

  const cpuPct = cpu?.cpu_percent ?? node.cpu_usage_pct ?? 0;
  const memPct = mem?.percent ?? node.memory_usage_pct ?? 0;
  const cpuQuotaCores = cpu?.quota_cores;
  const cpuAllocationLabel =
    typeof cpuQuotaCores === "number" && cpuQuotaCores > 0 && cpuQuotaCores < 1
      ? `${Number(cpuQuotaCores.toFixed(2))} vCPU`
      : cpu?.cores != null
        ? `${cpu.cores} Cores`
        : "--";
  const memUsedLabel =
    typeof mem?.used_mb === "number" && Number.isFinite(mem.used_mb)
      ? mem.used_mb >= 1024
        ? `${(mem.used_mb / 1024).toFixed(2)} GB`
        : `${Math.round(mem.used_mb)} MB`
      : mem?.used_gb != null
        ? `${mem.used_gb} GB`
        : "—";
  const formatSourceLabel = (src?: string) => {
    if (src === "cgroup_v2") return "cgroup v2";
    if (src === "cgroup_v1") return "cgroup v1";
    if (src === "process") return "process";
    if (src === "host") return "host";
    return null;
  };
  const cpuSourceLabel = formatSourceLabel(cpu?.source);
  const memSourceLabel = formatSourceLabel(mem?.source);
  const diskFreeGb = disk?.free_gb ?? node.disk_free_gb ?? 0;
  const diskTotalGb = disk?.total_gb ?? null;
  const diskUsedGb =
    disk?.used_gb ??
    (diskTotalGb !== null ? Math.max(0, Math.round((diskTotalGb - diskFreeGb) * 10) / 10) : null);
  const diskPct =
    disk?.percent ??
    (diskTotalGb !== null && diskTotalGb > 0 && diskUsedGb !== null
      ? Math.round((diskUsedGb / diskTotalGb) * 100)
      : null);

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-primary/20 bg-primary/5 p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Cpu className="h-5 w-5 text-primary" aria-hidden="true" />
          <div>
            <div className="text-xs font-bold text-foreground">{cpu?.model ?? "—"}</div>
            <div className="text-[11px] text-muted-foreground tabular-nums">
              {cpu?.cores
                ? `${cpu.cores} Cores (${cpu.logical_cores || cpu.threads || cpu.cores} Threads)`
                : "—"}{" "}
              &bull; {os?.host_os || os?.distro || "—"} ({os?.kernel || "—"})
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
          <span className="rounded bg-surface px-2.5 py-1 border border-border text-foreground">
            RAM: <strong>{mem?.total_gb ? `${mem.total_gb} GB` : "—"}</strong>
            {mem?.swap_total_gb ? ` (+${mem.swap_total_gb}G Swap)` : ""}
          </span>
          <span className="rounded bg-surface px-2.5 py-1 border border-border text-foreground">
            Disk: <strong>{diskTotalGb !== null ? `${diskTotalGb} GB` : "—"}</strong>
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
              <Cpu className="h-4 w-4 text-primary" aria-hidden="true" />
              {isVi ? "Bộ vi xử lý (CPU)" : "Processor (CPU)"}
            </span>
            <span className="font-mono text-sm font-bold tabular-nums text-foreground">
              {cpuPct.toFixed(1)}%
            </span>
          </div>

          <div
            role="progressbar"
            aria-label="CPU"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(cpuPct)}
            className="h-2 w-full overflow-hidden rounded-full bg-accent"
          >
            <div
              className={`h-full w-full origin-left transition-[transform,background-color] duration-300 ease-smooth ${
                cpuPct > 80 ? "bg-destructive" : cpuPct > 50 ? "bg-warn" : "bg-success"
              }`}
              style={{ transform: `scaleX(${Math.min(1, Math.max(0.02, cpuPct / 100))})` }}
            />
          </div>

          <div className="space-y-1.5 pt-1 border-t border-border/60 text-xs">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">
                {isVi ? "Tên vi xử lý:" : "Chip Model:"}
              </span>
              <strong
                className="text-foreground font-mono truncate max-w-[130px]"
                title={cpu?.model}
              >
                {cpu?.model?.replace(" Processor", "").replace("64-Core", "").trim() || "--"}
              </strong>
            </div>
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">{isVi ? "Số nhân (Cores):" : "Cores:"}</span>
              <strong className="text-foreground font-mono">{cpuAllocationLabel}</strong>
            </div>
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">{isVi ? "Kiến trúc:" : "Architecture:"}</span>
              <span className="flex items-center gap-1">
                {cpuSourceLabel ? (
                  <span className="font-mono text-[10px] bg-primary/10 px-1.5 py-0.5 rounded text-primary">
                    {cpuSourceLabel}
                  </span>
                ) : null}
                <span className="font-mono text-[10px] bg-accent px-1.5 py-0.5 rounded font-bold uppercase text-foreground">
                  {cpu?.architecture || cpu?.arch || "--"}
                </span>
              </span>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
              <Layers className="h-4 w-4 text-success" aria-hidden="true" />
              {isVi ? "Bộ nhớ RAM & Swap" : "Memory (RAM & Swap)"}
            </span>
            <span className="font-mono text-sm font-bold tabular-nums text-foreground">
              {memPct.toFixed(1)}%
            </span>
          </div>

          <div
            role="progressbar"
            aria-label="RAM"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(memPct)}
            className="h-2 w-full overflow-hidden rounded-full bg-accent"
          >
            <div
              className={`h-full w-full origin-left transition-[transform,background-color] duration-300 ease-smooth ${
                memPct > 85 ? "bg-destructive" : memPct > 65 ? "bg-warn" : "bg-success"
              }`}
              style={{ transform: `scaleX(${Math.min(1, Math.max(0.02, memPct / 100))})` }}
            />
          </div>

          <div className="space-y-1.5 pt-1 border-t border-border/60 text-xs">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">{isVi ? "Đang sử dụng:" : "Used:"}</span>
              <strong className="text-foreground font-mono tabular-nums">
                {memUsedLabel}
                {memSourceLabel ? (
                  <span className="ml-1 font-normal text-[10px] text-primary">
                    ({memSourceLabel})
                  </span>
                ) : null}
              </strong>
            </div>
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">{isVi ? "Tổng RAM:" : "Total RAM:"}</span>
              <strong className="text-foreground font-mono tabular-nums">
                {mem?.total_gb ? `${mem.total_gb} GB` : "—"}
              </strong>
            </div>
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">{isVi ? "Còn trống:" : "Available:"}</span>
              <strong className="text-success font-mono tabular-nums">
                {mem?.available_gb ? `${mem.available_gb} GB` : "—"}
              </strong>
            </div>
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">{isVi ? "Bộ đệm Swap:" : "Swap File:"}</span>
              <strong className="text-primary font-mono font-bold tabular-nums">
                {mem?.swap_total_gb ? `${mem.swap_total_gb} GB` : "—"}
              </strong>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
              <HardDrive className="h-4 w-4 text-signal" aria-hidden="true" />
              {isVi ? "Ổ đĩa & Lưu trữ" : "Storage & Disk"}
            </span>
            <span className="font-mono text-sm font-bold tabular-nums text-foreground">
              {diskPct !== null ? `${diskPct}%` : "—"}
            </span>
          </div>

          <div
            role="progressbar"
            aria-label="Disk"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={diskPct ?? 0}
            className="h-2 w-full overflow-hidden rounded-full bg-accent"
          >
            <div
              className={`h-full w-full origin-left transition-[transform,background-color] duration-300 ease-smooth ${
                diskPct !== null && diskPct > 85 ? "bg-destructive" : "bg-signal"
              }`}
              style={{
                transform: `scaleX(${Math.min(1, Math.max(0, (diskPct ?? 0) / 100))})`,
              }}
            />
          </div>

          <div className="space-y-1.5 pt-1 border-t border-border/60 text-xs">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">
                {isVi ? "Tổng dung lượng:" : "Total Disk:"}
              </span>
              <strong className="text-foreground font-mono">
                {diskTotalGb !== null ? `${diskTotalGb} GB` : "--"}
              </strong>
            </div>
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">
                {isVi ? "Dung lượng trống:" : "Free Disk:"}
              </span>
              <strong className="text-success font-mono">{diskFreeGb} GB</strong>
            </div>
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">{isVi ? "Đã sử dụng:" : "Used Disk:"}</span>
              <strong className="text-foreground font-mono">
                {diskUsedGb !== null ? `${diskUsedGb} GB` : "--"}
              </strong>
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
            <Box className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            {isVi ? "Hệ điều hành & Máy chủ Host" : "Host Operating System"}
          </h3>
          <div className="space-y-2 text-xs divide-y divide-border/40">
            <div className="flex items-center justify-between py-1">
              <span className="text-muted-foreground">
                {isVi ? "Hệ điều hành Host:" : "Host Distro:"}
              </span>
              <strong className="text-foreground font-medium">
                {os?.host_os || os?.distro || "--"}
              </strong>
            </div>
            <div className="flex items-center justify-between py-1">
              <span className="text-muted-foreground">
                {isVi ? "Nhà cung cấp Cloud:" : "Cloud Provider:"}
              </span>
              <strong className="text-primary font-bold">{os?.cloud_provider || "--"}</strong>
            </div>
            <div className="flex items-center justify-between py-1">
              <span className="text-muted-foreground">
                {isVi ? "Nhân Kernel:" : "Kernel Version:"}
              </span>
              <code className="text-foreground font-mono bg-accent/40 px-1.5 py-0.5 rounded text-[11px]">
                {os?.kernel || "--"}
              </code>
            </div>
            <div className="flex items-center justify-between py-1">
              <span className="text-muted-foreground">
                {isVi ? "Môi trường chạy:" : "Environment:"}
              </span>
              <span className="inline-flex items-center gap-1 text-xs font-semibold text-foreground">
                <Box className="h-3 w-3 text-primary" aria-hidden="true" />
                {os?.environment || "—"}
              </span>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
            <Terminal className="h-3.5 w-3.5 text-success" aria-hidden="true" />
            {isVi ? "Công cụ & Thời gian Chạy (Uptime)" : "Software Stack & Uptime"}
          </h3>
          <div className="space-y-2 text-xs divide-y divide-border/40">
            <div className="flex items-center justify-between py-1">
              <span className="text-muted-foreground">Agent Runtime:</span>
              <strong className="text-foreground font-mono">
                {runtime?.python_version || "--"}
              </strong>
            </div>
            <div className="flex items-center justify-between py-1">
              <span className="text-muted-foreground">FFmpeg Engine:</span>
              <span
                className="font-mono text-success font-semibold text-[11px] truncate max-w-[200px]"
                title={runtime?.ffmpeg_version}
              >
                {runtime?.ffmpeg_version || "--"}
              </span>
            </div>
            <div className="flex items-center justify-between py-1">
              <span className="text-muted-foreground">
                {runtime?.uptime_scope === "worker"
                  ? isVi
                    ? "Thời gian chạy Worker:"
                    : "Worker Uptime:"
                  : isVi
                    ? "Thời gian máy chủ chạy (Uptime):"
                    : "Server Uptime:"}
              </span>
              <strong className="text-primary font-mono font-bold">
                {runtime?.uptime_human || fmtUptime(runtime?.uptime_seconds, isVi)}
              </strong>
            </div>
            <div className="flex items-center justify-between py-1">
              <span className="text-muted-foreground">
                {isVi ? "Phiên bản Edge Agent:" : "Agent Version:"}
              </span>
              <span className="font-mono font-bold text-foreground">
                v{runtime?.node_agent_version || node.version || "1.0.0"}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
          <Globe className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {isVi ? "Vị trí Địa lý & Kết nối Mạng" : "Host & Geo Network Identity"}
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
          <div className="space-y-1">
            <span className="text-muted-foreground">
              {isVi ? "Quốc gia (Region):" : "Country:"}
            </span>
            <div className="font-bold text-foreground py-1 px-2 rounded bg-accent/30 flex items-center gap-1.5">
              <span>{regBadge.flag}</span>
              <span>{geo?.country || regBadge.label}</span>
            </div>
          </div>
          <div className="space-y-1">
            <span className="text-muted-foreground">
              {isVi ? "Thành phố / Khu vực:" : "City / Zone:"}
            </span>
            <div className="font-medium text-foreground py-1 px-2 rounded bg-accent/30 truncate">
              {geo?.city || "--"}
            </div>
          </div>
          <div className="space-y-1">
            <span className="text-muted-foreground">
              {isVi ? "Địa chỉ IP Node:" : "IP Address:"}
            </span>
            <div className="font-mono text-foreground py-1 px-2 rounded bg-accent/30">
              {node.ip_address || "--"}
            </div>
          </div>
          <div className="space-y-1">
            <span className="text-muted-foreground">Hostname:</span>
            <div className="font-mono text-foreground py-1 px-2 rounded bg-accent/30 truncate">
              {node.hostname || "--"}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function NodeWorkloadsTab({
  activeSessions,
  isVi,
  copiedKey,
  onCopy,
}: {
  activeSessions: NonNullable<WorkerNodeDetailWithInfo["active_sessions"]>;
  isVi: boolean;
  copiedKey: string | null;
  onCopy: (text: string, key: string) => void;
}) {
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
          <Activity className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {isVi ? "Các Luồng Ghi Đang Hoạt Động Trên Node" : "Active Recording Sessions"}
        </h3>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {activeSessions.length} {isVi ? "luồng đang ghi" : "active streams"}
        </span>
      </div>

      {activeSessions.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-surface-2/20 p-8 text-center space-y-2">
          <CheckCircle2 className="mx-auto h-8 w-8 text-success/70" aria-hidden="true" />
          <p className="text-sm font-semibold text-foreground">
            {isVi ? "Node đang ở trạng thái nhàn rỗi (Idle)" : "Node is currently idle"}
          </p>
          <p className="text-xs text-muted-foreground max-w-sm mx-auto">
            {isVi
              ? "Chưa có luồng livestream nào đang được xử lý trên node này. Node sẽ tự động nhận luồng ngay khi có kênh lên sóng."
              : "No active live streams assigned to this node right now. It will automatically claim tasks when streams start."}
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {activeSessions.map((sess) => (
            <div
              key={sess.session_id}
              className="rounded-xl border border-border bg-surface-2/40 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:border-primary/40 transition-colors"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-xs sm:text-sm text-foreground">
                    @{sess.target_username || "Unknown Channel"}
                  </span>
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-bold uppercase text-primary border border-primary/20">
                    {sess.platform_code || "stream"}
                  </span>
                  <span className="rounded-full bg-success/15 px-2 py-0.5 text-[10px] font-semibold text-success flex items-center gap-1">
                    <span
                      className="h-1.5 w-1.5 rounded-full bg-success animate-pulse"
                      aria-hidden="true"
                    />
                    {sess.status}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground tabular-nums">
                  <span>
                    ID:{" "}
                    <code className="font-mono bg-accent/40 px-1 rounded">
                      {sess.session_id.slice(0, 8)}…
                    </code>
                  </span>
                  {sess.duration_seconds !== null && (
                    <span>
                      {isVi ? "Thời lượng:" : "Duration:"}{" "}
                      <strong className="text-foreground tabular-nums">
                        {fmtDuration(sess.duration_seconds)}
                      </strong>
                    </span>
                  )}
                  {sess.progress_bytes_done > 0 && (
                    <span>
                      {isVi ? "Đã ghi:" : "Captured:"}{" "}
                      <strong className="text-foreground font-mono tabular-nums">
                        {fmtBytes(sess.progress_bytes_done)}
                      </strong>
                    </span>
                  )}
                  {sess.phase && (
                    <span className="text-accent-foreground font-mono text-[10px] bg-accent px-1.5 py-0.5 rounded">
                      {sess.phase}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => onCopy(sess.session_id, `sess-${sess.session_id}`)}
                  title={isVi ? "Sao chép Session ID" : "Copy Session ID"}
                  aria-label={isVi ? "Sao chép Session ID" : "Copy Session ID"}
                >
                  {copiedKey === `sess-${sess.session_id}` ? (
                    <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span className="text-[11px]">ID</span>
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function NodeSettingsTab({
  isVi,
  editStatus,
  setEditStatus,
  editRegion,
  setEditRegion,
  editMaxSlots,
  setEditMaxSlots,
  isFormDirty,
  setIsFormDirty,
  isSaving,
  onSave,
  dockerCmd,
  linuxOneShotCmd,
  linuxOneShotDisplayCmd,
  paasEnvCmd,
  paasEnvDisplayCmd,
  copiedKey,
  onCopy,
}: {
  isVi: boolean;
  editStatus: string;
  setEditStatus: (v: string) => void;
  editRegion: string;
  setEditRegion: (v: string) => void;
  editMaxSlots: number;
  setEditMaxSlots: (v: number) => void;
  isFormDirty: boolean;
  setIsFormDirty: (v: boolean) => void;
  isSaving: boolean;
  onSave: () => void;
  dockerCmd: string;
  linuxOneShotCmd: string;
  linuxOneShotDisplayCmd: string;
  paasEnvCmd?: string;
  paasEnvDisplayCmd?: string;
  copiedKey: string | null;
  onCopy: (text: string, key: string) => void;
}) {
  const [slotsDraft, setSlotsDraft] = useState(String(editMaxSlots));

  useEffect(() => {
    setSlotsDraft(String(editMaxSlots));
  }, [editMaxSlots]);

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-4">
        <div>
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
            <Sliders className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            {isVi ? "Điều chỉnh Vận hành Node" : "Operational Controls"}
          </h3>
          <p className="text-[11px] text-muted-foreground mt-0.5">
            {isVi
              ? "Cập nhật trực tiếp trạng thái và khả năng tiếp nhận tải mà không cần restart container."
              : "Modify live parameters without restarting container process."}
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
          <div className="space-y-1.5">
            <label
              htmlFor="node-op-status"
              className="font-semibold text-foreground flex items-center gap-1"
            >
              <Radio className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
              {isVi ? "Chế độ Vận hành:" : "Operational Mode:"}
            </label>
            <select
              id="node-op-status"
              name="status"
              value={editStatus}
              onChange={(e) => {
                setEditStatus(e.target.value);
                setIsFormDirty(true);
              }}
              className="h-10 w-full rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:h-9"
            >
              <option value="online" className="bg-popover text-popover-foreground">
                🟢 Online ({isVi ? "Sẵn sàng nhận luồng mới" : "Accepting jobs"})
              </option>
              <option value="paused" className="bg-popover text-popover-foreground">
                ⏸️ Paused ({isVi ? "Tạm dừng nhận luồng" : "Paused"})
              </option>
              <option value="draining" className="bg-popover text-popover-foreground">
                🟡 Draining ({isVi ? "Đợi xong luồng rồi dừng" : "Draining"})
              </option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="node-op-region"
              className="font-semibold text-foreground flex items-center gap-1"
            >
              <Globe className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
              {isVi ? "Mã Khu vực (Region):" : "Routing Region:"}
            </label>
            <input
              id="node-op-region"
              name="region"
              type="text"
              spellCheck={false}
              autoComplete="off"
              value={editRegion}
              onChange={(e) => {
                setEditRegion(e.target.value.toLowerCase().trim());
                setIsFormDirty(true);
              }}
              placeholder="fr, us, sg, vn…"
              className="h-10 w-full rounded-lg border border-border bg-background px-3 py-2 text-xs font-mono font-bold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:h-9"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="node-op-slots"
              className="font-semibold text-foreground flex items-center gap-1"
            >
              <Activity className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
              {isVi ? "Số Luồng Ghi Tối Đa:" : "Max Slots:"}
            </label>
            <input
              id="node-op-slots"
              name="max_slots"
              type="number"
              inputMode="numeric"
              min={1}
              max={100}
              value={slotsDraft}
              onChange={(e) => {
                setSlotsDraft(e.target.value);
                const parsed = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(parsed) && parsed > 0) {
                  setEditMaxSlots(Math.min(100, parsed));
                }
                setIsFormDirty(true);
              }}
              onBlur={() => {
                const parsed = Number.parseInt(slotsDraft, 10);
                const clamped = Number.isFinite(parsed) && parsed > 0 ? Math.min(100, parsed) : 1;
                setEditMaxSlots(clamped);
                setSlotsDraft(String(clamped));
              }}
              className="h-10 w-full rounded-lg border border-border bg-background px-3 py-2 text-xs font-mono font-bold tabular-nums text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:h-9"
            />
          </div>
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-border">
          <span className="text-[11px] text-muted-foreground">
            {isFormDirty
              ? isVi
                ? "⚠️ Bạn có thay đổi chưa lưu"
                : "⚠️ You have unsaved changes"
              : isVi
                ? "Cấu hình đang đồng bộ"
                : "Configuration is in sync"}
          </span>
          <Button size="sm" disabled={!isFormDirty || isSaving} onClick={onSave}>
            {isSaving ? (
              <span className="sk-spinner mr-1.5 inline-flex" aria-hidden="true">
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
            ) : (
              <Check className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" />
            )}
            {isVi ? "Lưu Thay Đổi" : "Save Changes"}
          </Button>
        </div>
      </div>

      <div className="terminal p-4 text-success">
        <div className="mb-2 flex items-center justify-between border-b border-border pb-2 data-label">
          <span className="flex items-center gap-1.5">
            <Terminal className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            {isVi ? "Lệnh Docker Run khởi chạy node này" : "Docker Run Command"}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => onCopy(dockerCmd, "docker-cmd")}
            className="text-primary hover:underline font-semibold"
          >
            {copiedKey === "docker-cmd" ? (
              <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {isVi ? "Sao chép lệnh" : "Copy Command"}
          </Button>
        </div>
        <pre className="text-[11px] leading-relaxed select-all whitespace-pre-wrap">
          {dockerCmd}
        </pre>
      </div>

      <div className="terminal p-4 text-signal">
        <div className="mb-2 flex items-center justify-between border-b border-border pb-2 data-label">
          <span className="flex items-center gap-1.5">
            <Terminal className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            {isVi
              ? "Lệnh 1-Shot Linux SSH / Container (No-Docker)"
              : "1-Shot Linux SSH / Container (No-Docker)"}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => onCopy(linuxOneShotCmd, "linux-cmd")}
            className="text-primary hover:underline font-semibold"
          >
            {copiedKey === "linux-cmd" ? (
              <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {isVi ? "Sao chép lệnh" : "Copy Command"}
          </Button>
        </div>
        <pre className="text-[11px] leading-relaxed select-all whitespace-pre-wrap">
          {linuxOneShotDisplayCmd}
        </pre>
      </div>

      {paasEnvCmd ? (
        <div className="terminal p-4 text-success">
          <div className="mb-2 flex items-center justify-between border-b border-border pb-2 data-label">
            <span className="flex items-center gap-1.5">
              <Terminal className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
              {isVi
                ? "Bộ biến Runtime Variables chuẩn PaaS (Northflank / Koyeb / Render)"
                : "Unified PaaS Runtime Variables (Northflank / Koyeb / Render)"}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onCopy(paasEnvCmd, "paas-env-cmd")}
              className="text-primary hover:underline font-semibold"
            >
              {copiedKey === "paas-env-cmd" ? (
                <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {isVi ? "Sao chép Env" : "Copy Env"}
            </Button>
          </div>
          <pre className="text-[11px] leading-relaxed select-all whitespace-pre-wrap">
            {paasEnvDisplayCmd ?? paasEnvCmd}
          </pre>
        </div>
      ) : null}
    </div>
  );
}
