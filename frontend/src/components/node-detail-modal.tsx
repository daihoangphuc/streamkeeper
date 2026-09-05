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
} from "lucide-react";
import { useState, useEffect } from "react";
import { toast } from "sonner";

import { useLang } from "@/lib/i18n";
import { api, describeApiError } from "@/lib/api-client";
import { fmtBytes, fmtDuration, fmtAgo } from "@/lib/format";
import { Button } from "@/components/ui/button";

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
  env_config: Record<string, unknown>;
}

interface NodeDetailModalProps {
  nodeId: string | null;
  initialNode?: WorkerNode | null;
  isOpen: boolean;
  onClose: () => void;
  workerAuthToken?: string;
}

export function NodeDetailModal({
  nodeId,
  initialNode,
  isOpen,
  onClose,
  workerAuthToken = "",
}: NodeDetailModalProps) {
  const lang = useLang();
  const queryClient = useQueryClient();

  const [activeTab, setActiveTab] = useState<"config" | "telemetry" | "workloads" | "deployment">(
    "config",
  );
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
      toast.success(
        lang === "vi" ? "Cập nhật cấu hình Node thành công!" : "Node configuration saved!",
      );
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
    toast.success(lang === "vi" ? "Đã sao chép vào bộ nhớ tạm!" : "Copied to clipboard!");
    setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
    }, 2000);
  };

  if (!isOpen || !node) return null;

  const activeSessions = nodeDetail?.active_sessions || [];
  const slotUtilizationPct =
    node.max_slots > 0 ? Math.min(100, Math.round((node.active_slots / node.max_slots) * 100)) : 0;

  // Generated Docker command tailored for this specific node
  const dockerCmd = `docker rm -f streamkeeper-edge 2>/dev/null || true
docker run -d --name streamkeeper-edge \\
  --restart unless-stopped \\
  -e MASTER_API_URL="${window.location.origin}" \\
  -e NODE_NAME="${node.node_name}" \\
  -e NODE_REGION="${node.region}" \\
  -e MAX_CONCURRENT_SLOTS=${node.max_slots} \\
  ${workerAuthToken ? `-e WORKER_AUTH_TOKEN="${workerAuthToken}" \\\n  ` : ""}ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest \\
  python -m apps.edge_worker.main`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4 backdrop-blur-md animate-in fade-in duration-200">
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-border bg-surface-2/40 px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary/10 text-primary border border-primary/20">
              <Server className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base sm:text-lg font-bold text-foreground">
                  {node.node_name}
                </h3>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ${
                    node.is_online
                      ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20"
                      : "bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/20"
                  }`}
                >
                  {node.is_online ? (
                    <>
                      <span className="relative flex h-2 w-2">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                        <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
                      </span>
                      Online
                    </>
                  ) : (
                    <>
                      <span className="h-2 w-2 rounded-full bg-rose-500" />
                      Offline
                    </>
                  )}
                </span>
                <span className="rounded bg-accent px-2 py-0.5 text-[11px] font-mono font-bold uppercase text-accent-foreground border border-border/50">
                  {node.region}
                </span>
              </div>
              <p className="text-xs text-muted-foreground flex items-center gap-2 mt-0.5">
                <span>{node.hostname || "unknown-host"}</span>
                {node.ip_address && (
                  <>
                    <span>&bull;</span>
                    <span className="font-mono">{node.ip_address}</span>
                  </>
                )}
                <span>&bull;</span>
                <span>v{node.version || "1.0.0"}</span>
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
              title={lang === "vi" ? "Làm mới dữ liệu node" : "Refresh telemetry"}
            >
              <RefreshCw className={`h-3.5 w-3.5 mr-1 ${isFetching ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">{lang === "vi" ? "Làm mới" : "Refresh"}</span>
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
              id: "config",
              label: lang === "vi" ? "⚙️ Cấu hình & Định danh" : "⚙️ Config & Identity",
            },
            {
              id: "telemetry",
              label: lang === "vi" ? "📊 Tài nguyên & Giám sát" : "📊 Telemetry & Metrics",
            },
            {
              id: "workloads",
              label: `${lang === "vi" ? "🎬 Tác vụ đang chạy" : "🎬 Active Workloads"} (${activeSessions.length})`,
            },
            {
              id: "deployment",
              label: lang === "vi" ? "🚀 Lệnh Triển khai & Env" : "🚀 Deployment & Spec",
            },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() =>
                setActiveTab(tab.id as "config" | "telemetry" | "workloads" | "deployment")
              }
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
          {/* TAB 1: CONFIGURATION & IDENTITY */}
          {activeTab === "config" && (
            <div className="space-y-5">
              {/* Node Core Identity Card */}
              <div className="rounded-xl border border-border bg-surface-2/30 p-4">
                <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-3 flex items-center gap-1.5">
                  <Server className="h-3.5 w-3.5 text-primary" />
                  {lang === "vi" ? "Thông tin Định danh Node" : "Node Identity Specification"}
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
                  <div className="space-y-1">
                    <span className="text-muted-foreground">Node UUID:</span>
                    <div className="flex items-center gap-1.5">
                      <code className="font-mono text-xs bg-accent/60 px-2 py-1 rounded select-all flex-1 truncate">
                        {node.id}
                      </code>
                      <button
                        onClick={() => handleCopy(node.id, "uuid")}
                        className="rounded p-1 hover:bg-accent text-muted-foreground hover:text-foreground"
                        title={lang === "vi" ? "Sao chép UUID" : "Copy UUID"}
                      >
                        {copiedKey === "uuid" ? (
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <span className="text-muted-foreground">
                      {lang === "vi" ? "Tên Node (NODE_NAME):" : "Node Name:"}
                    </span>
                    <div className="font-semibold text-foreground py-1 px-2 rounded bg-accent/30 font-mono">
                      {node.node_name}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <span className="text-muted-foreground">
                      {lang === "vi" ? "Địa chỉ IP máy chủ:" : "IP Address:"}
                    </span>
                    <div className="font-mono text-foreground py-1 px-2 rounded bg-accent/30">
                      {node.ip_address || "N/A"}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <span className="text-muted-foreground">Hostname:</span>
                    <div className="font-mono text-foreground py-1 px-2 rounded bg-accent/30 truncate">
                      {node.hostname || "unknown"}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <span className="text-muted-foreground">
                      {lang === "vi" ? "Thời gian đăng ký lần đầu:" : "Registered At:"}
                    </span>
                    <div className="text-foreground py-1 px-2 rounded bg-accent/30">
                      {node.created_at ? new Date(node.created_at).toLocaleString() : "N/A"}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <span className="text-muted-foreground">
                      {lang === "vi" ? "Nhịp tim cuối cùng:" : "Last Heartbeat:"}
                    </span>
                    <div className="text-foreground py-1 px-2 rounded bg-accent/30 flex items-center justify-between">
                      <span>{node.last_heartbeat_at ? fmtAgo(node.last_heartbeat_at) : "N/A"}</span>
                      <span className="text-[10px] text-muted-foreground">
                        {node.last_heartbeat_at
                          ? new Date(node.last_heartbeat_at).toLocaleTimeString()
                          : ""}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Operational Control Form */}
              <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                      <Sliders className="h-3.5 w-3.5 text-primary" />
                      {lang === "vi" ? "Điều chỉnh Cấu hình Vận hành" : "Operational Settings"}
                    </h4>
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      {lang === "vi"
                        ? "Thay đổi thông số điều khiển node trực tiếp mà không cần khởi động lại container."
                        : "Modify live runtime parameters without restarting the container process."}
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                  {/* Status selection */}
                  <div className="space-y-1.5">
                    <label className="font-semibold text-foreground flex items-center gap-1">
                      <Radio className="h-3.5 w-3.5 text-primary" />
                      {lang === "vi" ? "Chế độ Vận hành:" : "Operational Mode:"}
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
                        🟢 Online ({lang === "vi" ? "Sẵn sàng nhận job" : "Ready to accept jobs"})
                      </option>
                      <option value="paused">
                        ⏸️ Paused (
                        {lang === "vi"
                          ? "Tạm dừng nhận job mới"
                          : "Temporarily pause new jobs"}
                        )
                      </option>
                      <option value="draining">
                        🟡 Draining (
                        {lang === "vi"
                          ? "Đợi phiên hiện tại xong rồi dừng"
                          : "Finish current jobs then idle"}
                        )
                      </option>
                    </select>
                  </div>

                  {/* Region input */}
                  <div className="space-y-1.5">
                    <label className="font-semibold text-foreground flex items-center gap-1">
                      <Globe className="h-3.5 w-3.5 text-primary" />
                      {lang === "vi" ? "Mã Khu vực (Region):" : "Routing Region:"}
                    </label>
                    <input
                      type="text"
                      value={editRegion}
                      onChange={(e) => {
                        setEditRegion(e.target.value.toLowerCase().trim());
                        setIsFormDirty(true);
                      }}
                      placeholder="default, sg, us, eu..."
                      className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs font-mono font-bold text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                    />
                  </div>

                  {/* Max Slots input */}
                  <div className="space-y-1.5">
                    <label className="font-semibold text-foreground flex items-center gap-1">
                      <Activity className="h-3.5 w-3.5 text-primary" />
                      {lang === "vi" ? "Số Luồng Ghi Tối Đa (Max Slots):" : "Max Concurrent Slots:"}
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

                {/* Save button bar */}
                <div className="flex items-center justify-between pt-2 border-t border-border">
                  <span className="text-[11px] text-muted-foreground">
                    {isFormDirty
                      ? lang === "vi"
                        ? "⚠️ Bạn có thay đổi chưa lưu"
                        : "⚠️ You have unsaved changes"
                      : lang === "vi"
                        ? "Cấu hình đang đồng bộ với cụm"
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
                    {lang === "vi" ? "Lưu Cấu Hình" : "Save Changes"}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: TELEMETRY & METRICS */}
          {activeTab === "telemetry" && (
            <div className="space-y-5">
              {/* Slot Utilization Overview */}
              <div className="rounded-xl border border-border bg-surface-2/30 p-4">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-bold uppercase text-muted-foreground flex items-center gap-1.5">
                    <Activity className="h-3.5 w-3.5 text-primary" />
                    {lang === "vi" ? "Hiệu suất Sử dụng Slots" : "Slot Capacity & Utilization"}
                  </span>
                  <span className="font-mono text-xs font-bold">
                    {node.active_slots} / {node.max_slots} slots ({slotUtilizationPct}%)
                  </span>
                </div>
                <div className="h-3 w-full overflow-hidden rounded-full bg-accent">
                  <div
                    className={`h-full transition-all duration-300 ${
                      slotUtilizationPct > 80
                        ? "bg-rose-500"
                        : slotUtilizationPct > 50
                          ? "bg-amber-500"
                          : "bg-primary"
                    }`}
                    style={{ width: `${Math.max(2, slotUtilizationPct)}%` }}
                  />
                </div>
                <div className="mt-2 flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>
                    {lang === "vi" ? "Số slot khả dụng nhận job mới:" : "Available slots for new jobs:"}{" "}
                    <strong className="text-foreground">
                      {Math.max(0, node.max_slots - node.active_slots)}
                    </strong>
                  </span>
                  <span>
                    {lang === "vi" ? "Đã ghi hoàn tất trên node:" : "Total jobs completed:"}{" "}
                    <strong className="text-foreground">
                      {nodeDetail?.recent_completed_count ?? 0}
                    </strong>
                  </span>
                </div>
              </div>

              {/* Hardware Telemetry Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                {/* CPU Card */}
                <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                      <Cpu className="h-4 w-4 text-primary" /> CPU Usage
                    </span>
                    <span className="font-mono text-sm font-bold text-foreground">
                      {(node.cpu_usage_pct ?? 0).toFixed(1)}%
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-accent">
                    <div
                      className={`h-full ${
                        (node.cpu_usage_pct ?? 0) > 80
                          ? "bg-rose-500"
                          : (node.cpu_usage_pct ?? 0) > 50
                            ? "bg-amber-500"
                            : "bg-emerald-500"
                      }`}
                      style={{ width: `${Math.min(100, Math.max(2, node.cpu_usage_pct ?? 0))}%` }}
                    />
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {(node.cpu_usage_pct ?? 0) > 80
                      ? lang === "vi"
                        ? "Tải CPU đang rất cao, cân nhắc giảm max_slots"
                        : "High CPU load, consider reducing max slots"
                      : (node.cpu_usage_pct ?? 0) > 50
                        ? lang === "vi"
                          ? "Mức tải trung bình ổn định"
                          : "Moderate stable CPU load"
                        : lang === "vi"
                          ? "CPU đang rất rảnh rỗi"
                          : "CPU is healthy & idle"}
                  </p>
                </div>

                {/* RAM Card */}
                <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                      <Layers className="h-4 w-4 text-emerald-500" /> RAM Usage
                    </span>
                    <span className="font-mono text-sm font-bold text-foreground">
                      {(node.memory_usage_pct ?? 0).toFixed(1)}%
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-accent">
                    <div
                      className={`h-full ${
                        (node.memory_usage_pct ?? 0) > 85
                          ? "bg-rose-500"
                          : (node.memory_usage_pct ?? 0) > 65
                            ? "bg-amber-500"
                            : "bg-emerald-500"
                      }`}
                      style={{ width: `${Math.min(100, Math.max(2, node.memory_usage_pct ?? 0))}%` }}
                    />
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {lang === "vi"
                      ? "Bộ nhớ RAM hệ thống máy chủ VPS"
                      : "System physical RAM utilization"}
                  </p>
                </div>

                {/* Disk Free Card */}
                <div className="rounded-xl border border-border bg-surface-2/30 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                      <HardDrive className="h-4 w-4 text-blue-400" /> Disk Free
                    </span>
                    <span className="font-mono text-sm font-bold text-foreground">
                      {(node.disk_free_gb ?? 0).toFixed(1)} GB
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-accent">
                    <div className="h-full bg-blue-500" style={{ width: "100%" }} />
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {(node.disk_free_gb ?? 0) < 5
                      ? lang === "vi"
                        ? "⚠️ Ổ đĩa sắp đầy (< 5GB), cần dọn dẹp scratch"
                        : "⚠️ Low disk space (< 5GB)"
                      : lang === "vi"
                        ? "Dung lượng đệm tạm thời cho FFmpeg segments"
                        : "Scratch buffer space for TS segments"}
                  </p>
                </div>
              </div>

              {/* Heartbeat Status Health Banner */}
              <div className="rounded-xl border border-border bg-surface-2/30 p-4 flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <Clock className="h-4 w-4 text-muted-foreground" />
                  <div>
                    <div className="text-xs font-semibold text-foreground">
                      {lang === "vi" ? "Tần suất gửi Nhịp tim (Heartbeat)" : "Telemetry Pulse Rate"}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {lang === "vi"
                        ? "Node tự động báo cáo tình trạng mỗi 10 giây một lần"
                        : "Reports metrics every 10 seconds to Master Control Plane"}
                    </div>
                  </div>
                </div>
                <span className="font-mono text-xs text-primary font-semibold">10s Interval</span>
              </div>
            </div>
          )}

          {/* TAB 3: ACTIVE WORKLOADS */}
          {activeTab === "workloads" && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <Activity className="h-3.5 w-3.5 text-primary" />
                  {lang === "vi" ? "Các Phiên Ghi Đang Hoạt Động" : "Active Recording Workloads"}
                </h4>
                <span className="text-xs text-muted-foreground font-mono">
                  {activeSessions.length} {lang === "vi" ? "luồng đang ghi" : "active streams"}
                </span>
              </div>

              {activeSessions.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-surface-2/20 p-8 text-center space-y-2">
                  <CheckCircle2 className="mx-auto h-8 w-8 text-emerald-500/70" />
                  <p className="text-sm font-semibold text-foreground">
                    {lang === "vi"
                      ? "Node đang ở trạng thái nhàn rỗi (Idle)"
                      : "Node is currently idle"}
                  </p>
                  <p className="text-xs text-muted-foreground max-w-sm mx-auto">
                    {lang === "vi"
                      ? "Chưa có luồng livestream nào đang được phân bổ tới node này. Node sẽ tự động nhận luồng ngay khi có kênh lên sóng."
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
                              {lang === "vi" ? "Thời lượng:" : "Duration:"}{" "}
                              <strong className="text-foreground">
                                {fmtDuration(sess.duration_seconds)}
                              </strong>
                            </span>
                          )}
                          {sess.progress_bytes_done > 0 && (
                            <span>
                              {lang === "vi" ? "Đã ghi:" : "Captured:"}{" "}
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
                          title={lang === "vi" ? "Sao chép Session ID" : "Copy Session ID"}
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

          {/* TAB 4: DEPLOYMENT & ENVIRONMENT */}
          {activeTab === "deployment" && (
            <div className="space-y-4">
              <p className="text-xs text-muted-foreground">
                {lang === "vi"
                  ? "Cấu hình chuẩn hóa và câu lệnh khởi chạy để tái triển khai hoặc debug chính xác node này."
                  : "Runtime environment variables and launch commands tailored specifically for this worker node."}
              </p>

              {/* Environment Variables Table */}
              <div className="rounded-xl border border-border bg-surface-2/30 overflow-hidden">
                <div className="bg-surface-2/60 px-3.5 py-2 border-b border-border text-xs font-bold uppercase text-muted-foreground">
                  {lang === "vi" ? "Biến Môi Trường (Environment Variables)" : "Runtime Variables"}
                </div>
                <div className="divide-y divide-border/60 font-mono text-xs">
                  {[
                    { key: "MASTER_API_URL", val: window.location.origin },
                    { key: "NODE_NAME", val: node.node_name },
                    { key: "NODE_REGION", val: node.region },
                    { key: "MAX_CONCURRENT_SLOTS", val: String(node.max_slots) },
                    { key: "HEARTBEAT_INTERVAL", val: "10" },
                    { key: "SCRATCH_DIR", val: "/tmp/streamkeeper-edge" },
                  ].map((env) => (
                    <div
                      key={env.key}
                      className="px-3.5 py-2 flex items-center justify-between hover:bg-accent/20"
                    >
                      <span className="text-primary font-semibold">{env.key}</span>
                      <div className="flex items-center gap-1.5">
                        <span className="text-foreground bg-accent/40 px-1.5 py-0.5 rounded text-[11px]">
                          {env.val}
                        </span>
                        <button
                          onClick={() => handleCopy(env.val, env.key)}
                          className="p-1 text-muted-foreground hover:text-foreground"
                          title={lang === "vi" ? "Sao chép giá trị" : "Copy value"}
                        >
                          {copiedKey === env.key ? (
                            <Check className="h-3 w-3 text-emerald-500" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Docker CLI Command */}
              <div className="rounded-xl bg-black/90 p-4 font-mono text-xs text-emerald-400 border border-border/40">
                <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground border-b border-white/10 mb-2">
                  <span className="flex items-center gap-1.5">
                    <Terminal className="h-3.5 w-3.5 text-primary" />
                    {lang === "vi" ? "Lệnh Docker Run khởi động Node này" : "Docker Run Command"}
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
                    {lang === "vi" ? "Sao chép lệnh" : "Copy Command"}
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
              {lang === "vi" ? "Cập nhật lần cuối:" : "Last updated:"}{" "}
              {node.updated_at ? fmtAgo(node.updated_at) : (node.created_at ? fmtAgo(node.created_at) : "N/A")}
            </span>
          </div>

          <Button size="sm" variant="outline" onClick={onClose}>
            {lang === "vi" ? "Đóng" : "Close"}
          </Button>
        </div>
      </div>
    </div>
  );
}
