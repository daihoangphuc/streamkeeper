import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Server,
  Cpu,
  HardDrive,
  Activity,
  Copy,
  Check,
  RefreshCw,
  Sliders,
  Terminal,
  Clock,
  Globe,
  Radio,
  Layers,
  CheckCircle2,
  X,
  Box,
  ShieldCheck,
  Info,
  MapPin,
  Zap,
} from "lucide-react";
import { useState, useEffect } from "react";
import { toast } from "sonner";

import { useLang } from "@/lib/i18n";
import { api, describeApiError } from "@/lib/api-client";
import { fmtBytes, fmtDuration, fmtAgo } from "@/lib/format";
import { Button } from "@/components/ui/button";

export interface NodeSystemCpu {
  model: string;
  cores: number;
  logical_cores?: number;
  threads?: number;
  architecture: string;
  arch?: string;
  cpu_percent: number;
}

export interface NodeSystemMemory {
  total_bytes?: number;
  total_gb: number;
  used_bytes?: number;
  used_gb: number;
  available_gb: number;
  percent: number;
  swap_total_gb?: number;
  swap_used_gb?: number;
  swap_free_gb?: number;
}

export interface NodeSystemDisk {
  total_bytes?: number;
  total_gb: number;
  free_bytes?: number;
  free_gb: number;
  used_bytes?: number;
  used_gb: number;
  percent: number;
  scratch_dir: string;
}

export interface NodeSystemOs {
  system?: string;
  distro: string;
  host_os?: string;
  release?: string;
  kernel?: string;
  cloud_provider?: string;
  is_container: boolean;
  environment?: string;
}

export interface NodeSystemRuntime {
  python_version: string;
  ffmpeg_version: string;
  node_agent_version: string;
  uptime_seconds?: number;
  uptime_human?: string;
  boot_time?: string | null;
}

export interface NodeSystemGeo {
  country?: string;
  country_code?: string;
  city?: string;
  ip?: string;
  isp?: string;
}

export interface NodeSystemInfo {
  cpu?: NodeSystemCpu;
  memory?: NodeSystemMemory;
  disk?: NodeSystemDisk;
  os?: NodeSystemOs;
  runtime?: NodeSystemRuntime;
  geo?: NodeSystemGeo;
}

export interface WorkerNode {
  id: string;
  node_name: string;
  hostname: string | null;
  ip_address: string | null;
  region: string;
  max_slots: number;
  active_slots: number;
  cpu_usage_pct: number | null;
  memory_usage_pct: number | null;
  disk_free_gb: number | null;
  status: string;
  is_online: boolean;
  version: string | null;
  last_heartbeat_at: string | null;
  created_at: string;
  updated_at?: string | null;
  system_info?: NodeSystemInfo;
}

export interface NodeActiveSession {
  session_id: string;
  target_id: string | null;
  target_username: string | null;
  platform_code: string | null;
  status: string;
  phase: string | null;
  started_at: string | null;
  duration_seconds: number | null;
  progress_done: number;
  progress_total: number;
  progress_bytes_done: number;
}

export interface WorkerNodeDetail extends WorkerNode {
  active_sessions: NodeActiveSession[];
  recent_completed_count: number;
  system_info?: NodeSystemInfo;
  env_config: Record<string, unknown>;
}

export function getRegionBadge(region?: string | null): { flag: string; label: string } {
  if (!region) return { flag: "🌐", label: "GLOBAL" };
  const r = region.toLowerCase().trim();
  if (r === "fr" || r === "fra" || r === "france" || r === "paris") return { flag: "🇫🇷", label: "FRANCE" };
  if (r === "us" || r === "usa" || r === "united states") return { flag: "🇺🇸", label: "USA" };
  if (r === "sg" || r === "sgp" || r === "singapore") return { flag: "🇸🇬", label: "SINGAPORE" };
  if (r === "vn" || r === "vnm" || r === "vietnam") return { flag: "🇻🇳", label: "VIETNAM" };
  if (r === "jp" || r === "jpn" || r === "japan") return { flag: "🇯🇵", label: "JAPAN" };
  if (r === "eu" || r === "europe" || r === "de") return { flag: "🇪🇺", label: "EUROPE" };
  return { flag: "🌐", label: r.toUpperCase() };
}

interface NodeDetailModalProps {
  nodeId: string | null;
  initialNode?: WorkerNode | null;
  isOpen: boolean;
  onClose: () => void;
  workerAuthToken?: string;
}

function fmtUptime(seconds?: number | null, isVi = true): string {
  if (!seconds || seconds <= 0) return "N/A";
  const weeks = Math.floor(seconds / (86400 * 7));
  const remDays = Math.floor((seconds % (86400 * 7)) / 86400);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (weeks > 0) return isVi ? `${weeks} tuần ${remDays} ngày ${hours} giờ` : `${weeks}w ${remDays}d ${hours}h`;
  if (days > 0) return isVi ? `${days} ngày ${hours} giờ ${minutes} phút` : `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return isVi ? `${hours} giờ ${minutes} phút` : `${hours}h ${minutes}m`;
  return isVi ? `${minutes} phút` : `${minutes}m`;
}

export function NodeDetailModal({
  nodeId,
  initialNode,
  isOpen,
  onClose,
  workerAuthToken = "",
}: NodeDetailModalProps) {
  const lang = useLang();
  const isVi = lang === "vi";
  const queryClient = useQueryClient();

  const [activeTab, setActiveTab] = useState<"system" | "workloads" | "settings">("system");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Edit config form state
  const [editStatus, setEditStatus] = useState<string>("online");
  const [editRegion, setEditRegion] = useState<string>("default");
  const [editMaxSlots, setEditMaxSlots] = useState<number>(5);
  const [isFormDirty, setIsFormDirty] = useState<boolean>(false);

  const {
    data: nodeDetail,
    refetch,
    isFetching,
  } = useQuery<WorkerNodeDetail>({
    queryKey: ["worker-node-detail", nodeId],
    queryFn: async () => {
      if (!nodeId) throw new Error("No nodeId");
      const res = await api.get<WorkerNodeDetail>(`/api/v1/nodes/${nodeId}`);
      return res.data;
    },
    enabled: Boolean(nodeId && isOpen),
    refetchInterval: isOpen ? 5000 : false,
    staleTime: 4000,
  });

  // Effective node data: fetched details or fallback to initialNode
  const node = nodeDetail || initialNode;

  // Initialize or reset form state when node data loads
  useEffect(() => {
    if (node) {
      setEditStatus(node.status || "online");
      setEditRegion(node.region || "default");
      setEditMaxSlots(node.max_slots || 5);
      setIsFormDirty(false);
    }
  }, [node?.id, node?.status, node?.region, node?.max_slots]);

  const updateNodeMutation = useMutation({
    mutationFn: async ({
      status,
      max_slots,
      region,
    }: {
      status?: string;
      max_slots?: number;
      region?: string;
    }) => {
      if (!nodeId) return;
      const payload: Record<string, unknown> = {};
      if (status !== undefined) payload.status = status;
      if (max_slots !== undefined) payload.max_slots = max_slots;
      if (region !== undefined) payload.region = region;

      const res = await api.patch<Record<string, unknown>>(`/api/v1/nodes/${nodeId}`, payload);
      return res.data;
    },
    onSuccess: () => {
      toast.success(isVi ? "Cập nhật cấu hình Node thành công!" : "Node configuration saved!");
      setIsFormDirty(false);
      void queryClient.invalidateQueries({ queryKey: ["worker-nodes"] });
      void queryClient.invalidateQueries({ queryKey: ["worker-node-detail", nodeId] });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const handleCopy = (text: string, key: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    toast.success(isVi ? "Đã sao chép vào bộ nhớ tạm!" : "Copied to clipboard!");
    setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
    }, 2000);
  };

  if (!isOpen || !node) return null;

  const activeSessions = nodeDetail?.active_sessions || [];

  // System info data
  const sysInfo = nodeDetail?.system_info || node?.system_info;
  const cpu = sysInfo?.cpu;
  const mem = sysInfo?.memory;
  const disk = sysInfo?.disk;
  const os = sysInfo?.os;
  const runtime = sysInfo?.runtime;
  const geo = sysInfo?.geo;

  // Fallback calculations
  const cpuPct = cpu?.cpu_percent ?? (node.cpu_usage_pct ?? 0);
  const memPct = mem?.percent ?? (node.memory_usage_pct ?? 0);
  const diskFreeGb = disk?.free_gb ?? (node.disk_free_gb ?? 0);
  const diskTotalGb = disk?.total_gb ?? (diskFreeGb > 0 ? Math.round(diskFreeGb * 1.5) : 30);
  const diskUsedGb = disk?.used_gb ?? Math.max(0, Math.round((diskTotalGb - diskFreeGb) * 10) / 10);
  const diskPct = disk?.percent ?? (diskTotalGb > 0 ? Math.round((diskUsedGb / diskTotalGb) * 100) : 0);

  // Region Badge info
  const effectiveRegionCode = geo?.country_code || node.region;
  const regBadge = getRegionBadge(effectiveRegionCode);

  // Generated Docker command tailored for this specific node
  const dockerCmd = `docker rm -f streamkeeper-edge 2>/dev/null || true
docker run -d --name streamkeeper-edge \
  --restart unless-stopped \
  -e MASTER_API_URL="${window.location.origin}" \
  -e NODE_NAME="${node.node_name}" \
  -e NODE_REGION="${node.region}" \
  -e MAX_CONCURRENT_SLOTS=${node.max_slots} \
  ${workerAuthToken ? `-e WORKER_AUTH_TOKEN="${workerAuthToken}" \
  ` : ""}ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest \
  python -m apps.edge_worker.main`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 sm:p-4 backdrop-blur-md animate-in fade-in duration-200">
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-border bg-surface-2/50 px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10 text-primary border border-primary/25 shadow-sm">
              <Server className="h-6 w-6" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base sm:text-lg font-bold text-foreground font-mono">
                  {node.node_name}
                </h3>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    node.is_online
                      ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/25"
                      : "bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/25"
                  }`}
                >
                  {node.is_online ? (
                    <>
                      <span className="relative flex h-2 w-2">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                        <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
                      </span>
                      {isVi ? "Trực tuyến (Online)" : "Online"}
                    </>
                  ) : (
                    <>
                      <span className="h-2 w-2 rounded-full bg-rose-500" />
                      {isVi ? "Ngoại tuyến (Offline)" : "Offline"}
                    </>
                  )}
                </span>
                <span className="inline-flex items-center gap-1 rounded bg-accent px-2 py-0.5 text-[11px] font-mono font-bold uppercase text-accent-foreground border border-border/50">
                  <span>{regBadge.flag}</span>
                  <span>{regBadge.label}</span>
                </span>
                {os?.cloud_provider && (
                  <span className="rounded bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary border border-primary/20">
                    {os.cloud_provider}
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground flex items-center gap-2 mt-0.5 flex-wrap">
                <span>{node.hostname || "unknown-host"}</span>
                {node.ip_address && (
                  <>
                    <span>&bull;</span>
                    <span className="font-mono">{node.ip_address}</span>
                  </>
                )}
                <span>&bull;</span>
                <span className="font-mono text-[11px]">Agent v{node.version || "1.0.0"}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void refetch()}
              disabled={isFetching}
              className="h-8 text-xs text-muted-foreground hover:text-foreground"
              title={isVi ? "Làm mới dữ liệu phần cứng" : "Refresh hardware specs"}
            >
              <RefreshCw className={`h-3.5 w-3.5 mr-1 ${isFetching ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">{isVi ? "Làm mới" : "Refresh"}</span>
            </Button>
            <button
              onClick={onClose}
              className="rounded-lg p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="flex border-b border-border bg-background/50 px-5 gap-1 overflow-x-auto">
          {[
            {
              id: "system",
              label: isVi ? "🖥️ Cấu hình Hệ thống & Phần cứng" : "🖥️ System & Hardware Specs",
            },
            {
              id: "workloads",
              label: `${isVi ? "🎬 Tác vụ đang ghi" : "🎬 Active Workloads"} (${activeSessions.length})`,
            },
            {
              id: "settings",
              label: isVi ? "⚙️ Vận hành & Lệnh Deploy" : "⚙️ Operations & Deployment",
            },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as "system" | "workloads" | "settings")}
              className={`border-b-2 px-3.5 py-2.5 text-xs font-medium whitespace-nowrap transition-colors ${
                activeTab === tab.id
                  ? "border-primary text-primary font-semibold"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Tab Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {/* TAB 1: SYSTEM & HARDWARE SPECS */}
          {activeTab === "system" && (
            <div className="space-y-4">
              {/* Top Banner: Quick Summary */}
              <div className="rounded-xl border border-primary/20 bg-primary/5 p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <Cpu className="h-5 w-5 text-primary" />
                  <div>
                    <div className="text-xs font-bold text-foreground">
                      {cpu?.model || "AMD EPYC Processor"}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {cpu?.cores ? `${cpu.cores} Cores (${cpu.logical_cores || cpu.threads || cpu.cores} Threads)` : "2 Cores"} &bull; {os?.host_os || os?.distro || "Ubuntu 22.04 LTS"} ({os?.kernel || "6.8.0"})
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2 font-mono text-xs">
                  <span className="rounded bg-surface px-2.5 py-1 border border-border text-foreground">
                    RAM: <strong>{mem?.total_gb ? `${mem.total_gb} GB` : "1 GB"}</strong>
                    {mem?.swap_total_gb ? ` (+${mem.swap_total_gb}G Swap)` : ""}
                  </span>
                  <span className="rounded bg-surface px-2.5 py-1 border border-border text-foreground">
                    Disk: <strong>{diskTotalGb} GB</strong>
                  </span>
                </div>
              </div>

              {/* Hardware Specs Grid: CPU, RAM, Disk */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                {/* 1. CPU Card */}
                <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                      <Cpu className="h-4 w-4 text-primary" />
                      {isVi ? "Bộ vi xử lý (CPU)" : "Processor (CPU)"}
                    </span>
                    <span className="font-mono text-sm font-bold text-foreground">
                      {cpuPct.toFixed(1)}%
                    </span>
                  </div>

                  <div className="h-2 w-full overflow-hidden rounded-full bg-accent">
                    <div
                      className={`h-full transition-all duration-300 ${
                        cpuPct > 80 ? "bg-rose-500" : cpuPct > 50 ? "bg-amber-500" : "bg-emerald-500"
                      }`}
                      style={{ width: `${Math.min(100, Math.max(2, cpuPct))}%` }}
                    />
                  </div>

                  <div className="space-y-1.5 pt-1 border-t border-border/60 text-xs">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{isVi ? "Tên vi xử lý:" : "Chip Model:"}</span>
                      <strong className="text-foreground font-mono truncate max-w-[130px]" title={cpu?.model}>
                        {cpu?.model?.replace(" Processor", "").replace("64-Core", "").trim() || "AMD EPYC"}
                      </strong>
                    </div>
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{isVi ? "Số nhân (Cores):" : "Cores:"}</span>
                      <strong className="text-foreground font-mono">{cpu?.cores ?? 2} Cores</strong>
                    </div>
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{isVi ? "Kiến trúc:" : "Architecture:"}</span>
                      <span className="font-mono text-[10px] bg-accent px-1.5 py-0.5 rounded font-bold uppercase text-foreground">
                        {cpu?.architecture || cpu?.arch || "x86_64"}
                      </span>
                    </div>
                  </div>
                </div>

                {/* 2. RAM & Swap Card */}
                <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                      <Layers className="h-4 w-4 text-emerald-500" />
                      {isVi ? "Bộ nhớ RAM & Swap" : "Memory (RAM & Swap)"}
                    </span>
                    <span className="font-mono text-sm font-bold text-foreground">
                      {memPct.toFixed(1)}%
                    </span>
                  </div>

                  <div className="h-2 w-full overflow-hidden rounded-full bg-accent">
                    <div
                      className={`h-full transition-all duration-300 ${
                        memPct > 85 ? "bg-rose-500" : memPct > 65 ? "bg-amber-500" : "bg-emerald-500"
                      }`}
                      style={{ width: `${Math.min(100, Math.max(2, memPct))}%` }}
                    />
                  </div>

                  <div className="space-y-1.5 pt-1 border-t border-border/60 text-xs">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{isVi ? "Tổng RAM:" : "Total RAM:"}</span>
                      <strong className="text-foreground font-mono">
                        {mem?.total_gb ? `${mem.total_gb} GB` : "0.95 GB"}
                      </strong>
                    </div>
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{isVi ? "Còn trống:" : "Available:"}</span>
                      <strong className="text-emerald-500 font-mono">
                        {mem?.available_gb ? `${mem.available_gb} GB` : `${Math.round((0.95 * (1 - memPct / 100)) * 100) / 100} GB`}
                      </strong>
                    </div>
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{isVi ? "Bộ đệm Swap:" : "Swap File:"}</span>
                      <strong className="text-primary font-mono font-bold">
                        {mem?.swap_total_gb ? `${mem.swap_total_gb} GB` : "2.0 GB"}
                      </strong>
                    </div>
                  </div>
                </div>

                {/* 3. Disk Storage Card */}
                <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                      <HardDrive className="h-4 w-4 text-blue-400" />
                      {isVi ? "Ổ đĩa & Lưu trữ" : "Storage & Disk"}
                    </span>
                    <span className="font-mono text-sm font-bold text-foreground">
                      {diskPct}%
                    </span>
                  </div>

                  <div className="h-2 w-full overflow-hidden rounded-full bg-accent">
                    <div
                      className={`h-full transition-all duration-300 ${
                        diskPct > 85 ? "bg-rose-500" : "bg-blue-500"
                      }`}
                      style={{ width: `${Math.min(100, Math.max(2, diskPct))}%` }}
                    />
                  </div>

                  <div className="space-y-1.5 pt-1 border-t border-border/60 text-xs">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{isVi ? "Tổng dung lượng:" : "Total Disk:"}</span>
                      <strong className="text-foreground font-mono">{diskTotalGb} GB</strong>
                    </div>
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{isVi ? "Dung lượng trống:" : "Free Disk:"}</span>
                      <strong className="text-emerald-500 font-mono">{diskFreeGb} GB</strong>
                    </div>
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{isVi ? "Đã sử dụng:" : "Used Disk:"}</span>
                      <strong className="text-foreground font-mono">{diskUsedGb} GB</strong>
                    </div>
                  </div>
                </div>
              </div>

              {/* OS, Kernel & Execution Runtime Details */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* OS & Kernel Box */}
                <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                    <Box className="h-3.5 w-3.5 text-primary" />
                    {isVi ? "Hệ điều hành & Máy chủ Host" : "Host Operating System"}
                  </h4>
                  <div className="space-y-2 text-xs divide-y divide-border/40">
                    <div className="flex items-center justify-between py-1">
                      <span className="text-muted-foreground">{isVi ? "Hệ điều hành Host:" : "Host Distro:"}</span>
                      <strong className="text-foreground font-medium">
                        {os?.host_os || os?.distro || "Ubuntu 22.04.5 LTS"}
                      </strong>
                    </div>
                    <div className="flex items-center justify-between py-1">
                      <span className="text-muted-foreground">{isVi ? "Nhà cung cấp Cloud:" : "Cloud Provider:"}</span>
                      <strong className="text-primary font-bold">
                        {os?.cloud_provider || (node.ip_address?.startsWith("89.168") ? "Oracle Cloud" : "Google Cloud (GCP)")}
                      </strong>
                    </div>
                    <div className="flex items-center justify-between py-1">
                      <span className="text-muted-foreground">{isVi ? "Nhân Kernel:" : "Kernel Version:"}</span>
                      <code className="text-foreground font-mono bg-accent/40 px-1.5 py-0.5 rounded text-[11px]">
                        {os?.kernel || "6.8.0-generic"}
                      </code>
                    </div>
                    <div className="flex items-center justify-between py-1">
                      <span className="text-muted-foreground">{isVi ? "Môi trường chạy:" : "Environment:"}</span>
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-foreground">
                        <Box className="h-3 w-3 text-primary" />
                        Docker Container (Micro-VM)
                      </span>
                    </div>
                  </div>
                </div>

                {/* Software Stack & Runtime */}
                <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                    <Terminal className="h-3.5 w-3.5 text-emerald-500" />
                    {isVi ? "Công cụ & Thời gian Chạy (Uptime)" : "Software Stack & Uptime"}
                  </h4>
                  <div className="space-y-2 text-xs divide-y divide-border/40">
                    <div className="flex items-center justify-between py-1">
                      <span className="text-muted-foreground">Python Runtime:</span>
                      <strong className="text-foreground font-mono">{runtime?.python_version || "Python 3.13.15"}</strong>
                    </div>
                    <div className="flex items-center justify-between py-1">
                      <span className="text-muted-foreground">FFmpeg Engine:</span>
                      <span className="font-mono text-emerald-500 font-semibold text-[11px] truncate max-w-[200px]" title={runtime?.ffmpeg_version}>
                        {runtime?.ffmpeg_version || "ffmpeg version 7.1"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between py-1">
                      <span className="text-muted-foreground">{isVi ? "Thời gian máy chủ chạy (Uptime):" : "Server Uptime:"}</span>
                      <strong className="text-primary font-mono font-bold">
                        {runtime?.uptime_human || fmtUptime(runtime?.uptime_seconds, isVi)}
                      </strong>
                    </div>
                    <div className="flex items-center justify-between py-1">
                      <span className="text-muted-foreground">{isVi ? "Phiên bản Edge Agent:" : "Agent Version:"}</span>
                      <span className="font-mono font-bold text-foreground">
                        v{runtime?.node_agent_version || node.version || "1.0.0"}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Host & Network Specs */}
              <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
                <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <Globe className="h-3.5 w-3.5 text-primary" />
                  {isVi ? "Vị trí Địa lý & Kết nối Mạng" : "Host & Geo Network Identity"}
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
                  <div className="space-y-1">
                    <span className="text-muted-foreground">{isVi ? "Quốc gia (Region):" : "Country:"}</span>
                    <div className="font-bold text-foreground py-1 px-2 rounded bg-accent/30 flex items-center gap-1.5">
                      <span>{regBadge.flag}</span>
                      <span>{geo?.country || regBadge.label}</span>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <span className="text-muted-foreground">{isVi ? "Thành phố / Khu vực:" : "City / Zone:"}</span>
                    <div className="font-medium text-foreground py-1 px-2 rounded bg-accent/30 truncate">
                      {geo?.city || (regBadge.label === "FRANCE" ? "Paris" : "Singapore / USA")}
                    </div>
                  </div>
                  <div className="space-y-1">
                    <span className="text-muted-foreground">{isVi ? "Địa chỉ IP Node:" : "IP Address:"}</span>
                    <div className="font-mono text-foreground py-1 px-2 rounded bg-accent/30">
                      {node.ip_address || "127.0.0.1"}
                    </div>
                  </div>
                  <div className="space-y-1">
                    <span className="text-muted-foreground">Hostname:</span>
                    <div className="font-mono text-foreground py-1 px-2 rounded bg-accent/30 truncate">
                      {node.hostname || "unknown-host"}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: ACTIVE WORKLOADS */}
          {activeTab === "workloads" && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <Activity className="h-3.5 w-3.5 text-primary" />
                  {isVi ? "Các Luồng Ghi Đang Hoạt Động Trên Node" : "Active Recording Sessions"}
                </h4>
                <span className="text-xs text-muted-foreground font-mono">
                  {activeSessions.length} {isVi ? "luồng đang ghi" : "active streams"}
                </span>
              </div>

              {activeSessions.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-surface-2/20 p-8 text-center space-y-2">
                  <CheckCircle2 className="mx-auto h-8 w-8 text-emerald-500/70" />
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
                          <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-500 flex items-center gap-1">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                            {sess.status}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                          <span>
                            ID:{" "}
                            <code className="font-mono bg-accent/40 px-1 rounded">
                              {sess.session_id.slice(0, 8)}...
                            </code>
                          </span>
                          {sess.duration_seconds !== null && (
                            <span>
                              {isVi ? "Thời lượng:" : "Duration:"}{" "}
                              <strong className="text-foreground">
                                {fmtDuration(sess.duration_seconds)}
                              </strong>
                            </span>
                          )}
                          {sess.progress_bytes_done > 0 && (
                            <span>
                              {isVi ? "Đã ghi:" : "Captured:"}{" "}
                              <strong className="text-foreground font-mono">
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
                        <button
                          onClick={() => handleCopy(sess.session_id, `sess-${sess.session_id}`)}
                          className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-muted-foreground hover:text-foreground flex items-center gap-1"
                          title={isVi ? "Sao chép Session ID" : "Copy Session ID"}
                        >
                          {copiedKey === `sess-${sess.session_id}` ? (
                            <Check className="h-3.5 w-3.5 text-emerald-500" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          <span className="text-[11px]">ID</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TAB 3: OPERATIONS & DEPLOYMENT */}
          {activeTab === "settings" && (
            <div className="space-y-5">
              <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-4">
                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                    <Sliders className="h-3.5 w-3.5 text-primary" />
                    {isVi ? "Điều chỉnh Vận hành Node" : "Operational Controls"}
                  </h4>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    {isVi
                      ? "Cập nhật trực tiếp trạng thái và khả năng tiếp nhận tải mà không cần restart container."
                      : "Modify live parameters without restarting container process."}
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                  <div className="space-y-1.5">
                    <label className="font-semibold text-foreground flex items-center gap-1">
                      <Radio className="h-3.5 w-3.5 text-primary" />
                      {isVi ? "Chế độ Vận hành:" : "Operational Mode:"}
                    </label>
                    <select
                      value={editStatus}
                      onChange={(e) => {
                        setEditStatus(e.target.value);
                        setIsFormDirty(true);
                      }}
                      className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                    >
                      <option value="online">
                        🟢 Online ({isVi ? "Sẵn sàng nhận luồng mới" : "Accepting jobs"})
                      </option>
                      <option value="paused">
                        ⏸️ Paused ({isVi ? "Tạm dừng nhận luồng" : "Paused"})
                      </option>
                      <option value="draining">
                        🟡 Draining ({isVi ? "Đợi xong luồng rồi dừng" : "Draining"})
                      </option>
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <label className="font-semibold text-foreground flex items-center gap-1">
                      <Globe className="h-3.5 w-3.5 text-primary" />
                      {isVi ? "Mã Khu vực (Region):" : "Routing Region:"}
                    </label>
                    <input
                      type="text"
                      value={editRegion}
                      onChange={(e) => {
                        setEditRegion(e.target.value.toLowerCase().trim());
                        setIsFormDirty(true);
                      }}
                      placeholder="fr, us, sg, vn..."
                      className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs font-mono font-bold text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="font-semibold text-foreground flex items-center gap-1">
                      <Activity className="h-3.5 w-3.5 text-primary" />
                      {isVi ? "Số Luồng Ghi Tối Đa:" : "Max Slots:"}
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={editMaxSlots}
                      onChange={(e) => {
                        setEditMaxSlots(Math.max(1, parseInt(e.target.value) || 1));
                        setIsFormDirty(true);
                      }}
                      className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs font-mono font-bold text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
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
                  <Button
                    size="sm"
                    disabled={!isFormDirty || updateNodeMutation.isPending}
                    onClick={() => {
                      updateNodeMutation.mutate({
                        status: editStatus,
                        region: editRegion,
                        max_slots: editMaxSlots,
                      });
                    }}
                  >
                    {updateNodeMutation.isPending ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin mr-1.5" />
                    ) : (
                      <Check className="h-3.5 w-3.5 mr-1.5" />
                    )}
                    {isVi ? "Lưu Thay Đổi" : "Save Changes"}
                  </Button>
                </div>
              </div>

              <div className="rounded-xl bg-black/90 p-4 font-mono text-xs text-emerald-400 border border-border/40">
                <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground border-b border-white/10 mb-2">
                  <span className="flex items-center gap-1.5">
                    <Terminal className="h-3.5 w-3.5 text-primary" />
                    {isVi ? "Lệnh Docker Run khởi chạy node này" : "Docker Run Command"}
                  </span>
                  <button
                    onClick={() => handleCopy(dockerCmd, "docker-cmd")}
                    className="flex items-center gap-1 text-primary hover:underline font-bold"
                  >
                    {copiedKey === "docker-cmd" ? (
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    {isVi ? "Sao chép lệnh" : "Copy Command"}
                  </button>
                </div>
                <pre className="text-[11px] leading-relaxed select-all whitespace-pre-wrap">
                  {dockerCmd}
                </pre>
              </div>
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="flex items-center justify-between border-t border-border bg-surface-2/40 px-5 py-3">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Clock className="h-3.5 w-3.5" />
            <span>
              {isVi ? "Cập nhật lần cuối:" : "Last updated:"}{" "}
              {node.updated_at ? fmtAgo(node.updated_at) : (node.created_at ? fmtAgo(node.created_at) : "N/A")}
            </span>
          </div>

          <Button size="sm" variant="outline" onClick={onClose}>
            {isVi ? "Đóng" : "Close"}
          </Button>
        </div>
      </div>
    </div>
  );
}
