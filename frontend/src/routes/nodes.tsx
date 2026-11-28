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
  Edit2,
  Check,
  X,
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
import { NodeSetupModal } from "@/components/nodes/node-setup-modal";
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
  const [editingSlotsNodeId, setEditingSlotsNodeId] = useState<string | null>(null);
  const [tempSlotsValue, setTempSlotsValue] = useState<number>(10);
  const [workerAuthToken, setWorkerAuthToken] = useState("");
  const [provisionedOnce, setProvisionedOnce] = useState(false);
  const [issuedNodeName, setIssuedNodeName] = useState("");
  const [isProvisioningNode, setIsProvisioningNode] = useState(false);
  const [confirmReplaceToken, setConfirmReplaceToken] = useState(false);
  const [revokingNodeId, setRevokingNodeId] = useState<string | null>(null);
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
                  className="panel flex flex-col justify-between p-5 transition-colors hover:border-primary/40"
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
                                <span className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive">
                                  <XCircle className="h-3 w-3" /> Offline
                                </span>
                              );
                            }
                            if (node.status === "paused" || node.status === "draining") {
                              return (
                                <span className="inline-flex items-center gap-1 rounded-full bg-warn/10 px-2 py-0.5 text-xs font-medium text-warn">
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
                              <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success">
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
                                <strong className="text-success font-bold">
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
                                <strong className="text-signal font-bold">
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
                            className="touch-44 grid h-8 w-8 place-items-center rounded text-success transition-colors hover:bg-success/10 sm:h-auto sm:w-auto sm:p-1.5"
                          >
                            <PlayCircle className="h-4 w-4" />
                          </button>
                        )}
                        <button
                          onClick={() => setNodeToDelete(node)}
                          aria-label={lang === "vi" ? "Xoá node" : "Delete node"}
                          title={lang === "vi" ? "Xoá node" : "Delete node"}
                          className="touch-44 grid h-8 w-8 place-items-center rounded text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive sm:h-auto sm:w-auto sm:p-1.5"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                        <button
                          onClick={() => void revokeNode(node.id)}
                          disabled={revokingNodeId === node.id}
                          title={lang === "vi" ? "Thu hồi node này ngay" : "Revoke this node now"}
                          aria-label={lang === "vi" ? "Thu hồi node" : "Revoke node"}
                          className="touch-44 rounded px-2 py-1 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
                        >
                          {lang === "vi" ? "Thu hồi node này" : "Revoke node"}
                        </button>
                        <button
                          onClick={() => void rotateNode(node)}
                          title={lang === "vi" ? "Xoay vòng token 90 ngày" : "Rotate 90-day token"}
                          aria-label={lang === "vi" ? "Xoay token" : "Rotate token"}
                          className="touch-44 rounded px-2 py-1 text-[11px] font-medium text-warn transition-colors hover:bg-warn/10"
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
                                ? "bg-destructive"
                                : (node.cpu_usage_pct ?? 0) > 50
                                  ? "bg-warn"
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
                                ? "bg-destructive"
                                : (node.memory_usage_pct ?? 0) > 50
                                  ? "bg-warn"
                                  : "bg-success"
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
                                node.system_info.disk.percent > 85 ? "bg-destructive" : "bg-signal"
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

        <NodeSetupModal
          open={showSetupModal}
          onClose={() => setShowSetupModal(false)}
          lang={lang}
          workerAuthToken={workerAuthToken}
          setWorkerAuthToken={setWorkerAuthToken}
          issuedNodeName={issuedNodeName}
          provisionedOnce={provisionedOnce}
          isProvisioningNode={isProvisioningNode}
          customNodeName={customNodeName}
          setCustomNodeName={setCustomNodeName}
          customNodeRegion={customNodeRegion}
          setCustomNodeRegion={setCustomNodeRegion}
          customMaxSlots={customMaxSlots}
          setCustomMaxSlots={setCustomMaxSlots}
          onIssueToken={() => void issueNodeToken()}
        />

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
