import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  Server,
  Activity,
  Cpu,
  RefreshCw,
  Plus,
  Trash2,
  PauseCircle,
  PlayCircle,
  CheckCircle2,
  XCircle,
  Clock,
  Globe,
  Copy,
  Terminal,
  Edit2,
  Check,
  X,
  Eye,
  EyeOff,
  SlidersHorizontal,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useLang } from "@/lib/i18n";
import { describeApiError } from "@/lib/api-client";
import { nodesRepository } from "@/lib/repositories";
import type { WorkerNodeWithInfo } from "@/lib/api-types";
import { Topbar } from "@/components/app-shell";
import { KpiCard } from "@/components/kpi-card";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { NodeDetailModal, getRegionBadge } from "@/components/node-detail-modal";
import { AdminGuard } from "@/components/admin-guard";

export const Route = createFileRoute("/nodes")({
  component: () => (
    <AdminGuard>
      <NodesRoute />
    </AdminGuard>
  ),
});

type WorkerNode = WorkerNodeWithInfo;

function NodesRoute() {
  const lang = useLang();
  const queryClient = useQueryClient();
  const [showSetupModal, setShowSetupModal] = useState(false);
  const [selectedDetailNode, setSelectedDetailNode] = useState<WorkerNode | null>(null);
  const [setupTab, setSetupTab] = useState<"docker" | "hf" | "colab" | "koyeb">("docker");
  const [editingSlotsNodeId, setEditingSlotsNodeId] = useState<string | null>(null);
  const [tempSlotsValue, setTempSlotsValue] = useState<number>(10);
  const [workerAuthToken, setWorkerAuthToken] = useState("");
  const [provisionedOnce, setProvisionedOnce] = useState(false);
  const [issuedNodeName, setIssuedNodeName] = useState("");
  const [isProvisioningNode, setIsProvisioningNode] = useState(false);
  const [confirmReplaceToken, setConfirmReplaceToken] = useState(false);
  const [revokingNodeId, setRevokingNodeId] = useState<string | null>(null);
  const [showPlainToken, setShowPlainToken] = useState(false);
  const [customNodeName, setCustomNodeName] = useState("");
  const [customNodeRegion, setCustomNodeRegion] = useState("");
  const [customMaxSlots, setCustomMaxSlots] = useState(10);
  const [nodeToDelete, setNodeToDelete] = useState<WorkerNode | null>(null);

  const {
    data: nodes = [],
    isLoading,
    refetch,
    isFetching,
  } = useQuery<WorkerNode[]>({
    queryKey: ["worker-nodes"],
    queryFn: async () => {
      return nodesRepository.list();
    },
    // SSE đã invalidate khi có thay đổi; poll nền chỉ là fallback, tắt khi
    // tab ẩn / offline để tránh spam ERR_CONNECTION_REFUSED và nhấp nháy số liệu.
    refetchInterval: 15000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    staleTime: 10000,
  });

  const updateNodeMutation = useMutation({
    mutationFn: async ({
      id,
      status,
      max_slots,
      region,
    }: {
      id: string;
      status?: string;
      max_slots?: number;
      region?: string;
    }) => {
      const payload: Record<string, unknown> = {};
      if (status !== undefined) payload.status = status;
      if (max_slots !== undefined) payload.max_slots = max_slots;
      if (region !== undefined) payload.region = region;

      return nodesRepository.update(id, payload);
    },
    onSuccess: () => {
      toast.success(
        lang === "vi" ? "Đã cập nhật cấu hình Node thành công" : "Node configuration updated",
      );
      void queryClient.invalidateQueries({ queryKey: ["worker-nodes"] });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const deleteNodeMutation = useMutation({
    mutationFn: async (id: string) => {
      return nodesRepository.remove(id);
    },
    onSuccess: () => {
      toast.success(lang === "vi" ? "Đã xóa Node" : "Node deleted");
      void queryClient.invalidateQueries({ queryKey: ["worker-nodes"] });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const issueNodeToken = async (replaceDisplayedToken = false) => {
    if (provisionedOnce && workerAuthToken.trim() && !replaceDisplayedToken) {
      setConfirmReplaceToken(true);
      return;
    }
    const nodeName = customNodeName.trim() || `edge-${crypto.randomUUID().slice(0, 8)}`;
    setIsProvisioningNode(true);
    try {
      const result = await nodesRepository.provision({
        node_name: nodeName,
        region: customNodeRegion.trim() || "default",
        max_slots: Math.max(1, Math.min(100, customMaxSlots || 5)),
      });
      setIssuedNodeName(result.node_name);
      setCustomNodeName("");
      setWorkerAuthToken(result.worker_token);
      setProvisionedOnce(true);
      await queryClient.invalidateQueries({ queryKey: ["worker-nodes"] });
      toast.success(
        lang === "vi"
          ? "Đã cấp token riêng. Hãy sao chép lệnh ngay; token chỉ hiện một lần."
          : "Node token issued. Copy the command now; this token is shown only once.",
      );
    } catch (err) {
      toast.error(describeApiError(err).message);
    } finally {
      setIsProvisioningNode(false);
    }
  };

  const revokeNode = async (id: string) => {
    setRevokingNodeId(id);
    try {
      await nodesRepository.revoke(id);
      toast.success(lang === "vi" ? "Đã thu hồi token node" : "Node token revoked");
    } catch (err) {
      toast.error(describeApiError(err).message);
    } finally {
      setRevokingNodeId(null);
    }
  };

  const rotateNode = async (node: WorkerNode) => {
    try {
      const result = await nodesRepository.rotate(node.id);
      setWorkerAuthToken(result.worker_token);
      setIssuedNodeName(node.node_name);
      setCustomNodeName("");
      setCustomNodeRegion(node.region);
      setCustomMaxSlots(node.max_slots);
      setProvisionedOnce(true);
      setShowSetupModal(true);
      toast.success(
        lang === "vi"
          ? "Token mới hiển thị một lần trong hướng dẫn. Cập nhật cấu hình và khởi động lại node."
          : "The new token is shown once in setup. Update the worker config and restart it.",
      );
    } catch (err) {
      toast.error(describeApiError(err).message);
    }
  };

  const onlineNodes = nodes.filter((n) => n.is_online);
  const totalSlots = nodes.reduce((acc, n) => acc + (n.is_online ? n.max_slots : 0), 0);
  const activeSlots = nodes.reduce((acc, n) => acc + (n.is_online ? n.active_slots : 0), 0);
  const avgCpu =
    onlineNodes.length > 0
      ? (
          onlineNodes.reduce((acc, n) => acc + (n.cpu_usage_pct ?? 0), 0) / onlineNodes.length
        ).toFixed(1)
      : "0";

  return (
    <>
      <Topbar
        title="Edge Nodes"
        subtitle={`${nodes.length} nodes · ${onlineNodes.length} online · ${activeSlots}/${totalSlots} slots`}
        actions={
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" onClick={() => void refetch()} disabled={isFetching}>
              <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />{" "}
              {lang === "vi" ? "Làm mới" : "Refresh"}
            </Button>
            <Button size="sm" onClick={() => setShowSetupModal(true)}>
              <Plus className="h-3.5 w-3.5" />
              {lang === "vi" ? "Kết nối Node" : "Add Node"}
            </Button>
          </div>
        }
      />

      <div className="page-container">
        {/* Metrics Fleet Overview */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <KpiCard
            label={lang === "vi" ? "Node Đang Online" : "Online Nodes"}
            icon={<Server className="h-4 w-4" />}
            value={onlineNodes.length}
            note={`${lang === "vi" ? "trên tổng số" : "out of"} ${nodes.length} nodes`}
            accent="success"
          />
          <KpiCard
            label={lang === "vi" ? "Luồng Ghi Đồng Thời" : "Active Stream Slots"}
            icon={<Activity className="h-4 w-4" />}
            value={activeSlots}
            note={`${lang === "vi" ? "trên tổng số" : "out of"} ${totalSlots} slots`}
            accent="record"
          />
          <KpiCard
            label={lang === "vi" ? "Tải CPU Trung Bình" : "Avg Fleet CPU"}
            icon={<Cpu className="h-4 w-4" />}
            value={`${avgCpu}%`}
            note={lang === "vi" ? "toàn bộ node online" : "across active nodes"}
            accent="warn"
          />
          <KpiCard
            label={lang === "vi" ? "Khu Vực Phủ Sóng" : "Active Regions"}
            icon={<Globe className="h-4 w-4" />}
            value={new Set(nodes.map((n) => n.region)).size}
            note={lang === "vi" ? "khu vực địa lý" : "geographic regions"}
            accent="signal"
          />
        </div>

        {/* Node Cards List */}
        <div className="space-y-4">
          <h2 className="text-lg font-semibold tracking-tight">
            {lang === "vi" ? "Danh sách Edge Nodes" : "Connected Worker Fleet"}
          </h2>

          {isLoading ? (
            <div className="rounded-xl border border-border bg-surface p-8 text-center text-muted-foreground">
              <RefreshCw className="mx-auto h-6 w-6 animate-spin" />
              <p className="mt-2 text-sm">
                {lang === "vi" ? "Đang tải dữ liệu nodes..." : "Loading nodes..."}
              </p>
            </div>
          ) : nodes.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-surface/50 p-12 text-center">
              <Server className="mx-auto h-12 w-12 text-muted-foreground/50" />
              <h3 className="mt-4 text-base font-semibold">
                {lang === "vi" ? "Chưa có Edge Worker Node nào" : "No Edge Worker Nodes connected"}
              </h3>
              <p className="mt-1 text-sm text-muted-foreground">
                {lang === "vi"
                  ? "Kết nối thêm máy chủ phụ để mở rộng khả năng ghi đồng thời hàng trăm live stream"
                  : "Connect worker VPS to scale recording capacity across multiple servers"}
              </p>
              <button
                onClick={() => setShowSetupModal(true)}
                className="mt-4 inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:brightness-110"
              >
                <Plus className="h-4 w-4" />
                {lang === "vi" ? "Xem hướng dẫn kết nối VPS" : "Setup Edge Worker"}
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {nodes.map((node) => (
                <div
                  key={node.id}
                  className="flex flex-col justify-between rounded-xl border border-border bg-surface p-5 shadow-sm transition-all hover:border-primary/40"
                >
                  <div>
                    {/* Mobile: tiêu đề và nhóm nút hành động xếp dọc; từ sm mới nằm ngang.
                        Nhóm nút được phép xuống dòng để không tràn khỏi card. */}
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => setSelectedDetailNode(node)}
                            className="touch-expand rounded text-left font-semibold text-foreground transition-colors hover:text-primary"
                            title={lang === "vi" ? "Xem full cấu hình" : "View full configuration"}
                          >
                            {node.node_name}
                          </button>
                          {(() => {
                            // is_online chỉ nói heartbeat còn tươi; trạng thái
                            // vận hành (paused/draining) do admin đặt cần được
                            // hiển thị riêng thay vì đội lốt "Online".
                            if (!node.is_online) {
                              return (
                                <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/10 px-2 py-0.5 text-xs font-medium text-rose-600 dark:text-rose-400">
                                  <XCircle className="h-3 w-3" /> Offline
                                </span>
                              );
                            }
                            if (node.status === "paused" || node.status === "draining") {
                              return (
                                <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-600 dark:text-amber-400">
                                  <PauseCircle className="h-3 w-3" />
                                  {node.status === "paused"
                                    ? lang === "vi"
                                      ? "Tạm dừng"
                                      : "Paused"
                                    : lang === "vi"
                                      ? "Đang drain"
                                      : "Draining"}
                                </span>
                              );
                            }
                            return (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                                <CheckCircle2 className="h-3 w-3" /> Online
                              </span>
                            );
                          })()}
                          {(() => {
                            const reg = getRegionBadge(
                              node.system_info?.geo?.country_code || node.region,
                            );
                            return (
                              <span className="inline-flex items-center gap-1 rounded bg-accent px-2 py-0.5 text-[11px] font-mono font-bold uppercase text-accent-foreground border border-border/50">
                                <span>{reg.flag}</span>
                                <span>{reg.label}</span>
                              </span>
                            );
                          })()}
                          {node.system_info?.os?.cloud_provider && (
                            <span className="hidden sm:inline-flex rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary border border-primary/20">
                              {node.system_info.os.cloud_provider}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-xs text-muted-foreground flex items-center gap-1.5 flex-wrap">
                          <span>{node.hostname || "unknown-host"}</span>
                          {node.ip_address && (
                            <>
                              <span>&bull;</span>
                              <span className="font-mono text-foreground font-medium">
                                {node.ip_address}
                              </span>
                            </>
                          )}
                          <span>&bull;</span>
                          <span className="font-mono">v{node.version || "1.0.0"}</span>
                        </p>

                        {/* Real-time Hardware Specs Overview */}
                        {node.system_info && (
                          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
                            {node.system_info.cpu?.model && (
                              <span
                                className="inline-flex items-center gap-1 rounded bg-accent/70 px-2 py-0.5 text-foreground border border-border/50 font-semibold"
                                title={node.system_info.cpu.model}
                              >
                                <Cpu className="h-3 w-3 text-primary" />
                                <span className="truncate max-w-[170px]">
                                  {node.system_info.cpu.model
                                    .replace(" Processor", "")
                                    .replace("64-Core", "")
                                    .trim()}{" "}
                                  ({node.system_info.cpu.cores || 2}C)
                                </span>
                              </span>
                            )}
                            {node.system_info.memory?.total_gb && (
                              <span className="inline-flex items-center gap-1 rounded bg-accent/70 px-2 py-0.5 text-foreground border border-border/50">
                                <span>RAM:</span>
                                <strong className="text-emerald-500 font-bold">
                                  {node.system_info.memory.total_gb}G
                                </strong>
                                {node.system_info.memory.swap_total_gb ? (
                                  <span className="text-muted-foreground text-[10px]">
                                    (+{node.system_info.memory.swap_total_gb}G Swap)
                                  </span>
                                ) : null}
                              </span>
                            )}
                            {node.system_info.disk?.total_gb && (
                              <span className="inline-flex items-center gap-1 rounded bg-accent/70 px-2 py-0.5 text-foreground border border-border/50">
                                <span>Disk:</span>
                                <strong className="text-blue-400 font-bold">
                                  {node.system_info.disk.total_gb}G
                                </strong>
                                <span className="text-muted-foreground text-[10px]">
                                  (trống {node.system_info.disk.free_gb}G)
                                </span>
                              </span>
                            )}
                            {node.system_info.os?.host_os && (
                              <span
                                className="hidden md:inline-flex items-center gap-1 rounded bg-accent/70 px-2 py-0.5 text-muted-foreground border border-border/50"
                                title={node.system_info.os.distro}
                              >
                                <span className="truncate max-w-[140px]">
                                  {node.system_info.os.host_os}
                                </span>
                              </span>
                            )}
                            {node.system_info.runtime?.uptime_human && (
                              <span className="inline-flex items-center gap-1 rounded bg-primary/10 px-2 py-0.5 text-primary border border-primary/20 font-bold">
                                <Clock className="h-2.5 w-2.5" />
                                {node.system_info.runtime.uptime_human}
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1 sm:justify-end">
                        <button
                          onClick={() => setSelectedDetailNode(node)}
                          title={
                            lang === "vi"
                              ? "Xem full cấu hình & chi tiết node"
                              : "View full node configuration"
                          }
                          aria-label={
                            lang === "vi" ? "Xem chi tiết node" : "View node configuration"
                          }
                          className="touch-44 grid h-8 w-8 place-items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:h-auto sm:w-auto sm:p-1.5"
                        >
                          <SlidersHorizontal className="h-4 w-4" />
                        </button>
                        {node.status === "online" ? (
                          <button
                            onClick={() =>
                              updateNodeMutation.mutate({ id: node.id, status: "paused" })
                            }
                            title={lang === "vi" ? "Tạm dừng nhận job" : "Pause job claiming"}
                            aria-label={lang === "vi" ? "Tạm dừng node" : "Pause node"}
                            className="touch-44 grid h-8 w-8 place-items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:h-auto sm:w-auto sm:p-1.5"
                          >
                            <PauseCircle className="h-4 w-4" />
                          </button>
                        ) : (
                          <button
                            onClick={() =>
                              updateNodeMutation.mutate({ id: node.id, status: "online" })
                            }
                            title={lang === "vi" ? "Kích hoạt lại" : "Resume"}
                            aria-label={lang === "vi" ? "Kích hoạt node" : "Resume node"}
                            className="touch-44 grid h-8 w-8 place-items-center rounded text-emerald-500 transition-colors hover:bg-emerald-500/10 sm:h-auto sm:w-auto sm:p-1.5"
                          >
                            <PlayCircle className="h-4 w-4" />
                          </button>
                        )}
                        <button
                          onClick={() => setNodeToDelete(node)}
                          aria-label={lang === "vi" ? "Xoá node" : "Delete node"}
                          title={lang === "vi" ? "Xoá node" : "Delete node"}
                          className="touch-44 grid h-8 w-8 place-items-center rounded text-muted-foreground transition-colors hover:bg-rose-500/10 hover:text-rose-500 sm:h-auto sm:w-auto sm:p-1.5"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                        <button
                          onClick={() => void revokeNode(node.id)}
                          disabled={revokingNodeId === node.id}
                          title={lang === "vi" ? "Thu hồi node này ngay" : "Revoke this node now"}
                          aria-label={lang === "vi" ? "Thu hồi node" : "Revoke node"}
                          className="touch-44 rounded px-2 py-1 text-[11px] font-medium text-rose-500 transition-colors hover:bg-rose-500/10 disabled:opacity-50"
                        >
                          {lang === "vi" ? "Thu hồi node này" : "Revoke node"}
                        </button>
                        <button
                          onClick={() => void rotateNode(node)}
                          title={lang === "vi" ? "Xoay vòng token 90 ngày" : "Rotate 90-day token"}
                          aria-label={lang === "vi" ? "Xoay token" : "Rotate token"}
                          className="touch-44 rounded px-2 py-1 text-[11px] font-medium text-amber-500 transition-colors hover:bg-amber-500/10"
                        >
                          {lang === "vi" ? "Xoay token" : "Rotate token"}
                        </button>
                      </div>
                    </div>

                    {/* Telemetry Bars */}
                    <div className="mt-4 grid grid-cols-3 gap-3 border-t border-border pt-3">
                      <div>
                        <div className="flex items-center justify-between text-xs text-muted-foreground">
                          <span>CPU</span>
                          <span className="font-mono">{(node.cpu_usage_pct ?? 0).toFixed(1)}%</span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-accent">
                          <div
                            className={`h-full ${
                              (node.cpu_usage_pct ?? 0) > 80
                                ? "bg-rose-500"
                                : (node.cpu_usage_pct ?? 0) > 50
                                  ? "bg-amber-500"
                                  : "bg-primary"
                            }`}
                            style={{
                              width: `${Math.min(100, Math.max(2, node.cpu_usage_pct ?? 0))}%`,
                            }}
                          />
                        </div>
                      </div>

                      <div>
                        <div className="flex items-center justify-between text-xs text-muted-foreground">
                          <span>RAM</span>
                          <span className="font-mono">
                            {(node.memory_usage_pct ?? 0).toFixed(1)}%
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-accent">
                          <div
                            className={`h-full ${
                              (node.memory_usage_pct ?? 0) > 80
                                ? "bg-rose-500"
                                : (node.memory_usage_pct ?? 0) > 50
                                  ? "bg-amber-500"
                                  : "bg-emerald-500"
                            }`}
                            style={{
                              width: `${Math.min(100, Math.max(2, node.memory_usage_pct ?? 0))}%`,
                            }}
                          />
                        </div>
                      </div>

                      <div>
                        <div className="flex items-center justify-between text-xs text-muted-foreground">
                          <span>Disk Free</span>
                          <span className="font-mono">
                            {(node.disk_free_gb ?? 0).toFixed(1)} GB
                            {node.system_info?.disk?.total_gb
                              ? ` / ${node.system_info.disk.total_gb} GB`
                              : ""}
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-accent">
                          {/* Fill theo % đã dùng khi worker có báo total disk;
                              không có total thì để nền rỗng thay vì full giả. */}
                          {node.system_info?.disk?.percent !== undefined && (
                            <div
                              className={`h-full ${
                                node.system_info.disk.percent > 85 ? "bg-rose-500" : "bg-blue-500"
                              }`}
                              style={{
                                width: `${Math.min(100, Math.max(2, node.system_info.disk.percent))}%`,
                              }}
                            />
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="mt-4 flex items-center justify-between border-t border-border pt-3 text-xs text-muted-foreground">
                    <div className="flex items-center gap-1.5">
                      <Activity className="h-3.5 w-3.5 text-primary" />
                      <span>{lang === "vi" ? "Đang ghi:" : "Active slots:"} </span>

                      {editingSlotsNodeId === node.id ? (
                        <div className="flex items-center gap-1">
                          <strong className="text-foreground">{node.active_slots} /</strong>
                          <input
                            type="number"
                            min="1"
                            max="100"
                            value={tempSlotsValue}
                            onChange={(e) =>
                              setTempSlotsValue(Math.max(1, parseInt(e.target.value) || 1))
                            }
                            className="w-14 rounded border border-primary/50 bg-background px-1.5 py-0.5 text-xs font-mono font-bold text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                            autoFocus
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                updateNodeMutation.mutate({
                                  id: node.id,
                                  max_slots: tempSlotsValue,
                                });
                                setEditingSlotsNodeId(null);
                              } else if (e.key === "Escape") {
                                setEditingSlotsNodeId(null);
                              }
                            }}
                          />
                          <button
                            onClick={() => {
                              updateNodeMutation.mutate({ id: node.id, max_slots: tempSlotsValue });
                              setEditingSlotsNodeId(null);
                            }}
                            className="touch-44 grid h-8 w-8 place-items-center rounded bg-primary/20 text-primary transition-colors hover:bg-primary/30"
                            title={lang === "vi" ? "Lưu" : "Save"}
                            aria-label={lang === "vi" ? "Lưu" : "Save"}
                          >
                            <Check className="h-3.5 w-3.5" />
                          </button>
                          <button
                            onClick={() => setEditingSlotsNodeId(null)}
                            className="touch-44 grid h-8 w-8 place-items-center rounded bg-accent text-muted-foreground transition-colors hover:bg-accent/80"
                            title={lang === "vi" ? "Hủy" : "Cancel"}
                            aria-label={lang === "vi" ? "Hủy" : "Cancel"}
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ) : (
                        <div className="group/slot flex items-center gap-1.5">
                          <strong className="text-foreground font-mono">
                            {node.active_slots} / {node.max_slots}
                          </strong>
                          <button
                            onClick={() => {
                              setEditingSlotsNodeId(node.id);
                              setTempSlotsValue(node.max_slots);
                            }}
                            className="touch-44 grid h-8 w-8 place-items-center rounded opacity-60 transition-all hover:bg-accent hover:opacity-100 hover:text-primary"
                            title={lang === "vi" ? "Chỉnh sửa số Slots tối đa" : "Edit Max Slots"}
                            aria-label={lang === "vi" ? "Chỉnh sửa slots" : "Edit slots"}
                          >
                            <Edit2 className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      <Clock className="h-3.5 w-3.5" />
                      <span>
                        {node.last_heartbeat_at
                          ? new Date(node.last_heartbeat_at).toLocaleTimeString()
                          : "N/A"}
                      </span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Multi-Platform Setup Guide Modal */}
        {showSetupModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-md">
            <div className="safe-bottom flex max-h-[calc(100dvh-2rem)] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-border bg-surface p-4 shadow-2xl sm:p-6">
              <div className="flex items-center justify-between pb-4 border-b border-border">
                <div className="flex items-center gap-2.5">
                  <div className="rounded-lg bg-primary/10 p-2 text-primary">
                    <Terminal className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold">
                      {lang === "vi" ? "Thêm Edge Worker Node Mới" : "Deploy New Edge Worker Node"}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {lang === "vi"
                        ? "Chọn nền tảng máy chủ đám mây miễn phí để kết nối vào cụm ghi hình phân tán"
                        : "Choose a free cloud platform to attach as a distributed recording worker"}
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => setShowSetupModal(false)}
                  aria-label={lang === "vi" ? "Đóng" : "Close"}
                  className="touch-44 grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  ✕
                </button>
              </div>

              {/* Platform Selector Tabs */}
              <div className="scroll-x mt-4 flex shrink-0 gap-2 border-b border-border pb-3">
                {[
                  {
                    id: "docker",
                    label: "🐳 Docker (VPS / Codespaces / PC)",
                    color: "text-blue-400",
                  },
                  {
                    id: "hf",
                    label: "🤗 Hugging Face Spaces (Free 24/7)",
                    color: "text-amber-400",
                  },
                  {
                    id: "colab",
                    label: "🧠 Google Colab & Kaggle (30GB RAM)",
                    color: "text-emerald-400",
                  },
                  { id: "koyeb", label: "⚡ Koyeb & PaaS Cloud", color: "text-purple-400" },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    onClick={() => setSetupTab(tab.id as "docker" | "hf" | "colab" | "koyeb")}
                    className={`touch-44 shrink-0 whitespace-nowrap rounded-lg px-3 py-2 text-xs font-semibold transition-all ${
                      setupTab === tab.id
                        ? "bg-primary text-primary-foreground shadow-sm"
                        : "bg-accent/60 text-muted-foreground hover:bg-accent hover:text-foreground"
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="mt-4 overflow-y-auto space-y-4 pr-1 flex-1">
                {/* TAB 1: DOCKER */}
                {setupTab === "docker" && (
                  <div className="space-y-3">
                    <p className="text-xs text-muted-foreground">
                      {lang === "vi"
                        ? "Chạy container Docker chính thức trên bất kỳ máy chủ VPS (Codespaces, DigitalOcean, Oracle, PC ở nhà). Tự động ghi hình và đẩy thẳng về Telegram Storage."
                        : "Run this lightweight Docker container on any remote host. Recorded streams are sliced and uploaded directly to Telegram."}
                    </p>

                    {/* Auth Token Input */}
                    <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-amber-400">
                          🔑{" "}
                          {lang === "vi"
                            ? "WORKER_AUTH_TOKEN (dán từ env của Master)"
                            : "WORKER_AUTH_TOKEN (paste from Master env)"}
                        </span>
                        <button
                          type="button"
                          onClick={() => setShowPlainToken(!showPlainToken)}
                          className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                        >
                          {showPlainToken ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                          <span>
                            {showPlainToken
                              ? lang === "vi"
                                ? "Ẩn token"
                                : "Hide"
                              : lang === "vi"
                                ? "Hiện token"
                                : "Show"}
                          </span>
                        </button>
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        {lang === "vi"
                          ? "Mỗi node cần token riêng do Master cấp; token chỉ hiển thị một lần và hết hạn sau 90 ngày."
                          : "Each node needs its own Master-issued token. It is shown once and expires after 90 days."}
                      </p>
                      <Button
                        size="sm"
                        onClick={() => void issueNodeToken()}
                        disabled={isProvisioningNode}
                      >
                        {lang === "vi"
                          ? "Tạo node và cấp token riêng"
                          : "Create node and issue token"}
                      </Button>
                      {provisionedOnce && (
                        <p className="text-[11px] font-semibold text-amber-500">
                          {lang === "vi"
                            ? "Token sẽ không hiển thị lại. Hãy lưu lệnh khởi chạy an toàn."
                            : "This token will not be shown again. Save the launch command securely."}
                        </p>
                      )}
                      <div className="relative">
                        <input
                          type={showPlainToken ? "text" : "password"}
                          placeholder={
                            lang === "vi" ? "Dán token vào đây…" : "Paste your auth token here…"
                          }
                          value={workerAuthToken}
                          onChange={(e) => setWorkerAuthToken(e.target.value)}
                          className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                      </div>
                    </div>

                    {/* Tùy chỉnh Node (Tên, Khu vực, Slots) */}
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 rounded-xl border border-border/60 bg-surface-2/40 p-3">
                      <div className="sm:col-span-1 space-y-1">
                        <label className="text-[11px] font-semibold text-muted-foreground flex items-center gap-1">
                          🖥️ {lang === "vi" ? "Tên Node (Tùy chọn)" : "Node Name"}
                        </label>
                        <input
                          type="text"
                          placeholder="edge-vps-$(hostname)-$(date +%H%M%S)"
                          value={customNodeName}
                          onChange={(e) => setCustomNodeName(e.target.value)}
                          className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-mono text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[11px] font-semibold text-muted-foreground flex items-center gap-1">
                          🌐 {lang === "vi" ? "Khu vực (Region)" : "Region"}
                        </label>
                        <input
                          type="text"
                          placeholder="auto (tự detect)"
                          value={customNodeRegion}
                          onChange={(e) => setCustomNodeRegion(e.target.value)}
                          className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-mono text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[11px] font-semibold text-muted-foreground flex items-center gap-1">
                          ⚡ {lang === "vi" ? "Số luồng (Slots)" : "Max Slots"}
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={50}
                          value={customMaxSlots}
                          onChange={(e) => setCustomMaxSlots(Number(e.target.value) || 10)}
                          className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-mono text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                      </div>
                    </div>

                    <div className="rounded-xl bg-black/90 p-4 font-mono text-xs text-emerald-400 border border-border/40">
                      <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground">
                        <span>
                          1. {lang === "vi" ? "Lệnh khởi chạy Edge Worker" : "Launch Edge Worker"}
                        </span>
                        <button
                          onClick={() => {
                            const cleanToken = workerAuthToken.trim();
                            const tokenLine = cleanToken
                              ? `  -e WORKER_AUTH_TOKEN="${cleanToken}" \\\n`
                              : "";
                            const commandNodeName =
                              workerAuthToken.trim() && issuedNodeName
                                ? issuedNodeName
                                : customNodeName.trim();
                            const nodeNameArg = commandNodeName
                              ? `"${commandNodeName}"`
                              : `"edge-vps-$(hostname)-$(date +%H%M%S)"`;
                            const regionArg = customNodeRegion.trim() || "default";
                            const slotsArg = customMaxSlots > 0 ? customMaxSlots : 10;
                            const cmd = `docker rm -f streamkeeper-edge 2>/dev/null || true\ndocker pull ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest\ndocker run -d --name streamkeeper-edge \\\n  --restart unless-stopped \\\n  -e MASTER_API_URL="${window.location.origin}" \\\n  -e NODE_NAME=${nodeNameArg} \\\n  -e NODE_REGION="${regionArg}" \\\n  -e MAX_CONCURRENT_SLOTS=${slotsArg} \\\n${tokenLine}  ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest \\\n  python -m apps.edge_worker.main\ndocker logs -f streamkeeper-edge`;
                            void navigator.clipboard.writeText(cmd);
                            toast.success(
                              lang === "vi"
                                ? "Đã sao chép lệnh Edge Worker!"
                                : "Copied Edge Worker command!",
                            );
                          }}
                          className="flex items-center gap-1 text-primary hover:underline font-bold"
                        >
                          <Copy className="h-3.5 w-3.5" />{" "}
                          {lang === "vi" ? "Sao chép 1-Click" : "Copy"}
                        </button>
                      </div>
                      <code className="text-[11px] leading-relaxed block select-all">
                        docker rm -f streamkeeper-edge 2&gt;/dev/null || true
                        <br />
                        docker pull ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest
                        <br />
                        docker run -d --name streamkeeper-edge \<br />
                        &nbsp;&nbsp;--restart unless-stopped \<br />
                        &nbsp;&nbsp;-e MASTER_API_URL="{window.location.origin}" \<br />
                        &nbsp;&nbsp;-e NODE_NAME=
                        {workerAuthToken.trim() && issuedNodeName
                          ? `"${issuedNodeName}"`
                          : customNodeName.trim()
                            ? `"${customNodeName.trim()}"`
                            : '"edge-vps-$(hostname)-$(date +%H%M%S)"'}{" "}
                        \<br />
                        &nbsp;&nbsp;-e NODE_REGION="{customNodeRegion.trim() || "default"}" \<br />
                        &nbsp;&nbsp;-e MAX_CONCURRENT_SLOTS=
                        {customMaxSlots > 0 ? customMaxSlots : 10} \<br />
                        {workerAuthToken.trim() && (
                          <span className="text-amber-400">
                            &nbsp;&nbsp;-e WORKER_AUTH_TOKEN="
                            {showPlainToken
                              ? workerAuthToken.trim()
                              : `${workerAuthToken.trim().slice(0, 8)}...${workerAuthToken.trim().slice(-6)}`}
                            " \<br />
                          </span>
                        )}
                        &nbsp;&nbsp;ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest \
                        <br />
                        &nbsp;&nbsp;python -m apps.edge_worker.main
                        <br />
                        docker logs -f streamkeeper-edge
                      </code>
                    </div>

                    <div className="rounded-xl bg-black/90 p-4 font-mono text-xs text-cyan-400 border border-border/40">
                      <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground">
                        <span>
                          2.{" "}
                          {lang === "vi"
                            ? "Tự động cập nhật 24/7 (Watchtower - Khuyên dùng)"
                            : "Auto-update 24/7 (Watchtower - Recommended)"}
                        </span>
                        <button
                          onClick={() => {
                            const cmd = `docker run -d \\\n  --name watchtower \\\n  --restart unless-stopped \\\n  -e DOCKER_API_VERSION=1.44 \\\n  -v /var/run/docker.sock:/var/run/docker.sock \\\n  containrrr/watchtower \\\n  --interval 300 \\\n  --cleanup \\\n  --include-restarting \\\n  streamkeeper-edge`;
                            void navigator.clipboard.writeText(
                              `docker rm -f watchtower 2>/dev/null || true\n${cmd}`,
                            );
                            toast.success(
                              lang === "vi"
                                ? "Đã sao chép lệnh Watchtower!"
                                : "Copied Watchtower command!",
                            );
                          }}
                          className="flex items-center gap-1 text-primary hover:underline font-bold"
                        >
                          <Copy className="h-3.5 w-3.5" /> {lang === "vi" ? "Sao chép" : "Copy"}
                        </button>
                      </div>
                      <code className="text-[11px] leading-relaxed block">
                        docker rm -f watchtower 2&gt;/dev/null || true
                        <br />
                        docker run -d \<br />
                        &nbsp;&nbsp;--name watchtower \<br />
                        &nbsp;&nbsp;--restart unless-stopped \<br />
                        &nbsp;&nbsp;-e DOCKER_API_VERSION=1.44 \<br />
                        &nbsp;&nbsp;-v /var/run/docker.sock:/var/run/docker.sock \<br />
                        &nbsp;&nbsp;containrrr/watchtower \<br />
                        &nbsp;&nbsp;--interval 300 \<br />
                        &nbsp;&nbsp;--cleanup \<br />
                        &nbsp;&nbsp;--include-restarting \<br />
                        &nbsp;&nbsp;streamkeeper-edge
                      </code>
                    </div>
                  </div>
                )}

                {/* TAB 2: HUGGING FACE SPACES */}
                {setupTab === "hf" && (
                  <div className="space-y-3">
                    <p className="text-xs text-muted-foreground">
                      {lang === "vi"
                        ? "Tạo một Space miễn phí trên Hugging Face (chọn Docker SDK). Mỗi Space được miễn phí 2 Core, 16GB RAM chạy 24/7 vĩnh viễn không cần thẻ ngân hàng!"
                        : "Create a free Docker Space on Hugging Face. Each Space includes 2 CPU, 16GB RAM running 24/7 with zero credit card required."}
                    </p>

                    <div className="rounded-xl bg-black/90 p-4 font-mono text-xs text-amber-300 border border-border/40">
                      <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground">
                        <span>Nội dung file Dockerfile</span>
                        <button
                          onClick={() => {
                            const cleanToken = workerAuthToken.trim();
                            const tokenEnv = cleanToken
                              ? `    WORKER_AUTH_TOKEN="${cleanToken}" \\\n`
                              : "";
                            const hfNodeName =
                              (workerAuthToken.trim() && issuedNodeName
                                ? issuedNodeName
                                : customNodeName.trim()) ||
                              `hf-worker-${Math.random().toString(36).substring(2, 6)}`;
                            const hfRegion = customNodeRegion.trim() || "hf-eu";
                            const hfSlots = customMaxSlots > 0 ? customMaxSlots : 15;
                            const code = `FROM ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest\n\nENV MASTER_API_URL="${window.location.origin}" \\\n${tokenEnv}    NODE_NAME="${hfNodeName}" \\\n    NODE_REGION="${hfRegion}" \\\n    MAX_CONCURRENT_SLOTS=${hfSlots}\n\nCMD ["python", "-m", "apps.edge_worker.main"]`;
                            void navigator.clipboard.writeText(code);
                            toast.success(
                              lang === "vi"
                                ? "Đã sao chép Dockerfile cho Hugging Face!"
                                : "Copied Dockerfile!",
                            );
                          }}
                          className="flex items-center gap-1 text-primary hover:underline font-bold"
                        >
                          <Copy className="h-3.5 w-3.5" />{" "}
                          {lang === "vi" ? "Sao chép Dockerfile" : "Copy"}
                        </button>
                      </div>
                      <code className="text-[11px] leading-relaxed block">
                        FROM ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest
                        <br />
                        <br />
                        ENV MASTER_API_URL="{window.location.origin}" \<br />
                        {workerAuthToken.trim() && (
                          <>
                            &nbsp;&nbsp;&nbsp;&nbsp;WORKER_AUTH_TOKEN="
                            {showPlainToken
                              ? workerAuthToken.trim()
                              : `${workerAuthToken.trim().slice(0, 8)}...`}
                            " \<br />
                          </>
                        )}
                        &nbsp;&nbsp;&nbsp;&nbsp;NODE_NAME="hf-worker-eu" \<br />
                        &nbsp;&nbsp;&nbsp;&nbsp;NODE_REGION="hf-eu" \<br />
                        &nbsp;&nbsp;&nbsp;&nbsp;MAX_CONCURRENT_SLOTS=15
                        <br />
                        <br />
                        CMD ["python", "-m", "apps.edge_worker.main"]
                      </code>
                    </div>
                  </div>
                )}

                {/* TAB 3: GOOGLE COLAB & KAGGLE */}
                {setupTab === "colab" && (
                  <div className="space-y-3">
                    <p className="text-xs text-muted-foreground">
                      {lang === "vi"
                        ? "Chạy trên Google Colab hoặc Kaggle Notebook để tận dụng RAM 12GB - 30GB và mạng Google Fiber 1Gbps miễn phí!"
                        : "Run directly in Google Colab or Kaggle Notebook to leverage 30GB RAM and Google Fiber networking."}
                    </p>

                    <div className="rounded-xl bg-black/90 p-4 font-mono text-xs text-emerald-300 border border-border/40">
                      <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground">
                        <span>Mã Notebook 1-Click (.ipynb)</span>
                        <button
                          onClick={() => {
                            const cleanToken = workerAuthToken.trim();
                            const tokenLine = cleanToken
                              ? `os.environ["WORKER_AUTH_TOKEN"] = "${cleanToken}"\n`
                              : "";
                            const nodeName =
                              (workerAuthToken.trim() && issuedNodeName
                                ? issuedNodeName
                                : customNodeName.trim()) || "colab-worker";
                            const region = customNodeRegion.trim() || "us";
                            const slots = customMaxSlots > 0 ? customMaxSlots : 20;
                            const code = `!pip install httpx psutil\n!git clone --depth 1 https://github.com/daihoangphuc/streamkeeper.git /tmp/sk\n%cd /tmp/sk/backend\n!pip install -e .\nimport os\nos.environ["MASTER_API_URL"] = "${window.location.origin}"\n${tokenLine}os.environ["NODE_NAME"] = "${nodeName}"\nos.environ["NODE_REGION"] = "${region}"\nos.environ["MAX_CONCURRENT_SLOTS"] = "${slots}"\n!python -m apps.edge_worker.main`;
                            void navigator.clipboard.writeText(code);
                            toast.success(
                              lang === "vi" ? "Đã sao chép mã Colab!" : "Copied Colab code!",
                            );
                          }}
                          className="flex items-center gap-1 text-primary hover:underline font-bold"
                        >
                          <Copy className="h-3.5 w-3.5" />{" "}
                          {lang === "vi" ? "Sao chép mã Colab" : "Copy"}
                        </button>
                      </div>
                      <code className="text-[11px] leading-relaxed block">
                        !pip install httpx psutil
                        <br />
                        !git clone --depth 1 https://github.com/daihoangphuc/streamkeeper.git
                        /tmp/sk
                        <br />
                        %cd /tmp/sk/backend
                        <br />
                        !pip install -e .<br />
                        import os
                        <br />
                        os.environ["MASTER_API_URL"] = "{window.location.origin}"<br />
                        {workerAuthToken.trim() && (
                          <>
                            os.environ["WORKER_AUTH_TOKEN"] = "
                            {showPlainToken
                              ? workerAuthToken.trim()
                              : `${workerAuthToken.trim().slice(0, 8)}...`}
                            "<br />
                          </>
                        )}
                        os.environ["NODE_NAME"] = "colab-worker-fast"
                        <br />
                        os.environ["NODE_REGION"] = "us"
                        <br />
                        os.environ["MAX_CONCURRENT_SLOTS"] = "20"
                        <br />
                        !python -m apps.edge_worker.main
                      </code>
                    </div>
                  </div>
                )}

                {/* TAB 4: KOYEB / PAAS */}
                {setupTab === "koyeb" && (
                  <div className="space-y-3">
                    <p className="text-xs text-muted-foreground">
                      {lang === "vi"
                        ? "Triển khai miễn phí 24/7 trên Koyeb, Render hoặc bất kỳ nền tảng PaaS nào hỗ trợ Docker Container."
                        : "Deploy for free on Koyeb, Render, or any PaaS container platform."}
                    </p>

                    <div className="rounded-xl border border-border bg-surface-2/70 p-4 text-xs space-y-2">
                      <div className="font-semibold text-foreground">
                        {lang === "vi"
                          ? "Cấu hình Service trên Koyeb / Render:"
                          : "Configuration for Koyeb / Render:"}
                      </div>
                      <ul className="list-disc list-inside space-y-1 text-muted-foreground text-[11px]">
                        <li>
                          <strong>Image:</strong>{" "}
                          <code className="text-primary font-mono">
                            ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest
                          </code>
                        </li>
                        <li>
                          <strong>Command / Entrypoint:</strong>{" "}
                          <code className="text-primary font-mono">
                            python -m apps.edge_worker.main
                          </code>
                        </li>
                        <li>
                          <strong>Environment Variable 1:</strong>{" "}
                          <code className="font-mono">MASTER_API_URL={window.location.origin}</code>
                        </li>
                        <li>
                          <strong>Environment Variable 2:</strong>{" "}
                          <code className="font-mono">MAX_CONCURRENT_SLOTS=10</code>
                        </li>
                        {workerAuthToken.trim() && (
                          <li>
                            <strong>Environment Variable 3:</strong>{" "}
                            <code className="font-mono">
                              WORKER_AUTH_TOKEN=
                              {showPlainToken
                                ? workerAuthToken.trim()
                                : `${workerAuthToken.trim().slice(0, 8)}...`}
                            </code>
                          </li>
                        )}
                      </ul>
                    </div>
                  </div>
                )}
              </div>

              <div className="mt-5 flex justify-end border-t border-border pt-3">
                <button
                  onClick={() => setShowSetupModal(false)}
                  className="rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-foreground hover:bg-accent/80 transition-colors"
                >
                  {lang === "vi" ? "Đóng" : "Close"}
                </button>
              </div>
            </div>
          </div>
        )}

        <ConfirmDialog
          open={confirmReplaceToken}
          onOpenChange={setConfirmReplaceToken}
          title={
            lang === "vi" ? "Cấp token cho node tiếp theo?" : "Issue a token for another node?"
          }
          description={
            lang === "vi"
              ? "Token đang hiển thị sẽ bị thay thế và không thể xem lại. Hãy sao chép lệnh hiện tại trước khi tiếp tục."
              : "The displayed token will be replaced and cannot be recovered. Copy its launch command before continuing."
          }
          confirmLabel={lang === "vi" ? "Tiếp tục cấp token" : "Issue next token"}
          cancelLabel={lang === "vi" ? "Quay lại" : "Go back"}
          onConfirm={() => {
            setConfirmReplaceToken(false);
            void issueNodeToken(true);
          }}
        />

        {/* Confirm delete (thay window.confirm: cùng hệ dialog của app) */}
        <ConfirmDialog
          open={nodeToDelete !== null}
          onOpenChange={(open) => {
            if (!open) setNodeToDelete(null);
          }}
          title={lang === "vi" ? "Xóa Edge Node này?" : "Delete this Edge Node?"}
          description={
            nodeToDelete
              ? lang === "vi"
                ? `Node "${nodeToDelete.node_name}" sẽ bị gỡ khỏi fleet. Node đang chạy sẽ tự đăng ký lại khi restart.`
                : `Node "${nodeToDelete.node_name}" will be removed from the fleet. A running node re-registers on restart.`
              : undefined
          }
          confirmLabel={lang === "vi" ? "Xóa" : "Delete"}
          cancelLabel={lang === "vi" ? "Huỷ" : "Cancel"}
          destructive
          loading={deleteNodeMutation.isPending}
          onConfirm={() => {
            if (!nodeToDelete) return;
            deleteNodeMutation.mutate(nodeToDelete.id, {
              onSuccess: () => setNodeToDelete(null),
              onSettled: () => setNodeToDelete(null),
            });
          }}
        />

        {/* Full Node Configuration Modal */}
        <NodeDetailModal
          nodeId={selectedDetailNode?.id ?? null}
          initialNode={selectedDetailNode}
          isOpen={selectedDetailNode !== null}
          onClose={() => setSelectedDetailNode(null)}
          workerAuthToken={workerAuthToken}
        />
      </div>
    </>
  );
}
