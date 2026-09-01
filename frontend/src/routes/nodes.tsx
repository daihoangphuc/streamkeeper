import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  Server,
  Activity,
  Cpu,
  HardDrive,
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
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useLang } from "@/lib/i18n";
import { apiKeyStore } from "@/lib/api-key-store";
import { Topbar } from "@/components/app-shell";
import { Button } from "@/components/ui/button";

export const Route = createFileRoute("/nodes")({
  component: NodesRoute,
});

interface WorkerNode {
  id: string;
  node_name: string;
  hostname: string | null;
  ip_address: string | null;
  region: string;
  max_slots: number;
  active_slots: number;
  cpu_usage_pct: number;
  memory_usage_pct: number;
  disk_free_gb: number;
  status: string;
  is_online: boolean;
  version: string | null;
  last_heartbeat_at: string | null;
  created_at: string;
}

function NodesRoute() {
  const lang = useLang();
  const queryClient = useQueryClient();
  const [showSetupModal, setShowSetupModal] = useState(false);

  const { data: nodes = [], isLoading, refetch, isFetching } = useQuery<WorkerNode[]>({
    queryKey: ["worker-nodes"],
    queryFn: async () => {
      const apiKey = apiKeyStore.getSnapshot();
      const res = await fetch("/api/v1/nodes", {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) throw new Error("Failed to load worker nodes");
      return res.json();
    },
    refetchInterval: 2500,
    refetchOnWindowFocus: true,
  });

  const updateNodeMutation = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: string }) => {
      const apiKey = apiKeyStore.getSnapshot();
      const res = await fetch(`/api/v1/nodes/${id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error("Failed to update node status");
      return res.json();
    },
    onSuccess: () => {
      toast.success(lang === "vi" ? "Đã cập nhật trạng thái Node" : "Node status updated");
      void queryClient.invalidateQueries({ queryKey: ["worker-nodes"] });
    },
    onError: (err: Error) => {
      toast.error(err.message);
    },
  });

  const deleteNodeMutation = useMutation({
    mutationFn: async (id: string) => {
      const apiKey = apiKeyStore.getSnapshot();
      const res = await fetch(`/api/v1/nodes/${id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) throw new Error("Failed to delete node");
      return res.json();
    },
    onSuccess: () => {
      toast.success(lang === "vi" ? "Đã xóa Node" : "Node deleted");
      void queryClient.invalidateQueries({ queryKey: ["worker-nodes"] });
    },
    onError: (err: Error) => {
      toast.error(err.message);
    },
  });

  const onlineNodes = nodes.filter((n) => n.is_online);
  const totalSlots = nodes.reduce((acc, n) => acc + (n.is_online ? n.max_slots : 0), 0);
  const activeSlots = nodes.reduce((acc, n) => acc + (n.is_online ? n.active_slots : 0), 0);
  const avgCpu =
    onlineNodes.length > 0
      ? (onlineNodes.reduce((acc, n) => acc + n.cpu_usage_pct, 0) / onlineNodes.length).toFixed(1)
      : "0";

  return (
    <>
      <Topbar
        title="Edge Nodes"
        subtitle={`${nodes.length} nodes · ${onlineNodes.length} online · ${activeSlots}/${totalSlots} slots`}
        actions={
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void refetch()}
              disabled={isFetching}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />{" "}
              {lang === "vi" ? "Làm mới" : "Refresh"}
            </Button>
            <Button
              size="sm"
              onClick={() => setShowSetupModal(true)}
            >
              <Plus className="h-3.5 w-3.5" />
              {lang === "vi" ? "Kết nối Node" : "Add Node"}
            </Button>
          </div>
        }
      />

      <div className="space-y-6 p-4 sm:p-6">
        {/* Metrics Fleet Overview */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-surface p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-semibold uppercase tracking-wider">
              {lang === "vi" ? "Node Đang Online" : "Online Nodes"}
            </span>
            <Server className="h-5 w-5 text-emerald-500" />
          </div>
          <div className="mt-2 text-3xl font-extrabold">
            {onlineNodes.length} <span className="text-sm font-normal text-muted-foreground">/ {nodes.length}</span>
          </div>
        </div>

        <div className="rounded-xl border border-border bg-surface p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-semibold uppercase tracking-wider">
              {lang === "vi" ? "Luồng Ghi Đồng Thời" : "Active Stream Slots"}
            </span>
            <Activity className="h-5 w-5 text-blue-500" />
          </div>
          <div className="mt-2 text-3xl font-extrabold">
            {activeSlots} <span className="text-sm font-normal text-muted-foreground">/ {totalSlots}</span>
          </div>
        </div>

        <div className="rounded-xl border border-border bg-surface p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-semibold uppercase tracking-wider">
              {lang === "vi" ? "Tải CPU Trung Bình" : "Avg Fleet CPU"}
            </span>
            <Cpu className="h-5 w-5 text-amber-500" />
          </div>
          <div className="mt-2 text-3xl font-extrabold">{avgCpu}%</div>
        </div>

        <div className="rounded-xl border border-border bg-surface p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-semibold uppercase tracking-wider">
              {lang === "vi" ? "Khu Vực Phủ Sóng" : "Active Regions"}
            </span>
            <Globe className="h-5 w-5 text-purple-500" />
          </div>
          <div className="mt-2 text-3xl font-extrabold">
            {new Set(nodes.map((n) => n.region)).size}
          </div>
        </div>
      </div>

      {/* Node Cards List */}
      <div className="space-y-4">
        <h2 className="text-lg font-semibold tracking-tight">
          {lang === "vi" ? "Danh sách Edge Nodes" : "Connected Worker Fleet"}
        </h2>

        {isLoading ? (
          <div className="rounded-xl border border-border bg-surface p-8 text-center text-muted-foreground">
            <RefreshCw className="mx-auto h-6 w-6 animate-spin" />
            <p className="mt-2 text-sm">{lang === "vi" ? "Đang tải dữ liệu nodes..." : "Loading nodes..."}</p>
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
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-foreground">{node.node_name}</span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${
                            node.is_online
                              ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                              : "bg-rose-500/10 text-rose-600 dark:text-rose-400"
                          }`}
                        >
                          {node.is_online ? (
                            <>
                              <CheckCircle2 className="h-3 w-3" /> Online
                            </>
                          ) : (
                            <>
                              <XCircle className="h-3 w-3" /> Offline
                            </>
                          )}
                        </span>
                        <span className="rounded bg-accent px-1.5 py-0.5 text-[10px] font-semibold uppercase text-accent-foreground">
                          {node.region}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {node.hostname || "unknown-host"} {node.ip_address ? `(${node.ip_address})` : ""} &bull; v
                        {node.version || "1.0.0"}
                      </p>
                    </div>

                    <div className="flex items-center gap-1">
                      {node.status === "online" ? (
                        <button
                          onClick={() => updateNodeMutation.mutate({ id: node.id, status: "paused" })}
                          title={lang === "vi" ? "Tạm dừng nhận job" : "Pause job claiming"}
                          className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <PauseCircle className="h-4 w-4" />
                        </button>
                      ) : (
                        <button
                          onClick={() => updateNodeMutation.mutate({ id: node.id, status: "online" })}
                          title={lang === "vi" ? "Kích hoạt lại" : "Resume"}
                          className="rounded p-1.5 text-emerald-500 hover:bg-emerald-500/10"
                        >
                          <PlayCircle className="h-4 w-4" />
                        </button>
                      )}
                      <button
                        onClick={() => {
                          if (confirm(lang === "vi" ? "Xác nhận xóa node này?" : "Delete this node?")) {
                            deleteNodeMutation.mutate(node.id);
                          }
                        }}
                        className="rounded p-1.5 text-muted-foreground hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  {/* Telemetry Bars */}
                  <div className="mt-4 grid grid-cols-3 gap-3 border-t border-border pt-3">
                    <div>
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>CPU</span>
                        <span className="font-mono">{node.cpu_usage_pct.toFixed(1)}%</span>
                      </div>
                      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-accent">
                        <div
                          className={`h-full ${
                            node.cpu_usage_pct > 80
                              ? "bg-rose-500"
                              : node.cpu_usage_pct > 50
                              ? "bg-amber-500"
                              : "bg-primary"
                          }`}
                          style={{ width: `${Math.min(100, Math.max(2, node.cpu_usage_pct))}%` }}
                        />
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>RAM</span>
                        <span className="font-mono">{node.memory_usage_pct.toFixed(1)}%</span>
                      </div>
                      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-accent">
                        <div
                          className={`h-full ${
                            node.memory_usage_pct > 80
                              ? "bg-rose-500"
                              : node.memory_usage_pct > 50
                              ? "bg-amber-500"
                              : "bg-emerald-500"
                          }`}
                          style={{ width: `${Math.min(100, Math.max(2, node.memory_usage_pct))}%` }}
                        />
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>Disk Free</span>
                        <span className="font-mono">{node.disk_free_gb.toFixed(1)} GB</span>
                      </div>
                      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-accent">
                        <div className="h-full bg-emerald-500" style={{ width: "100%" }} />
                      </div>
                    </div>
                  </div>
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-border pt-3 text-xs text-muted-foreground">
                  <div className="flex items-center gap-1.5">
                    <Activity className="h-3.5 w-3.5 text-primary" />
                    <span>
                      {lang === "vi" ? "Đang ghi:" : "Active slots:"}{" "}
                      <strong className="text-foreground">
                        {node.active_slots} / {node.max_slots}
                      </strong>
                    </span>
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

      {/* Setup Guide Modal */}
      {showSetupModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <div className="max-w-2xl w-full rounded-2xl border border-border bg-surface p-6 shadow-2xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Terminal className="h-5 w-5 text-primary" />
                <h3 className="text-lg font-bold">
                  {lang === "vi" ? "Hướng dẫn kết nối Edge Worker VPS" : "Deploy Edge Worker on Remote VPS"}
                </h3>
              </div>
              <button
                onClick={() => setShowSetupModal(false)}
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                ✕
              </button>
            </div>

            <p className="mt-2 text-sm text-muted-foreground">
              {lang === "vi"
                ? "Chạy container Docker siêu nhẹ trên bất kỳ VPS nào (chỉ cần cài Docker). Worker sẽ tự kết nối và nhận lệnh ghi hình."
                : "Run this lightweight Docker container on any remote VPS to start accepting recording tasks automatically."}
            </p>

            <div className="mt-4 space-y-3">
              <div className="rounded-lg bg-black/90 p-4 font-mono text-xs text-emerald-400">
                <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground">
                  <span>1. Lệnh khởi chạy Edge Worker</span>
                  <button
                    onClick={() => {
                      const cmd = `docker run -d --name streamkeeper-edge \\\n  --restart unless-stopped \\\n  -e MASTER_API_URL="${window.location.origin}" \\\n  -e NODE_NAME="edge-vps-$(hostname)" \\\n  -e NODE_REGION="sg" \\\n  -e MAX_CONCURRENT_SLOTS=10 \\\n  ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest \\\n  python -m apps.edge_worker.main`;
                      void navigator.clipboard.writeText(cmd);
                      toast.success(lang === "vi" ? "Đã sao chép lệnh Edge Worker!" : "Copied Edge Worker command!");
                    }}
                    className="flex items-center gap-1 text-primary hover:underline"
                  >
                    <Copy className="h-3 w-3" /> {lang === "vi" ? "Sao chép" : "Copy"}
                  </button>
                </div>
                <code>
                  docker run -d --name streamkeeper-edge \<br />
                  &nbsp;&nbsp;--restart unless-stopped \<br />
                  &nbsp;&nbsp;-e MASTER_API_URL="{window.location.origin}" \<br />
                  &nbsp;&nbsp;-e NODE_NAME="edge-vps-$(hostname)" \<br />
                  &nbsp;&nbsp;-e NODE_REGION="sg" \<br />
                  &nbsp;&nbsp;-e MAX_CONCURRENT_SLOTS=10 \<br />
                  &nbsp;&nbsp;ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest \<br />
                  &nbsp;&nbsp;python -m apps.edge_worker.main
                </code>
              </div>

              <div className="rounded-lg bg-black/90 p-4 font-mono text-xs text-cyan-400">
                <div className="flex items-center justify-between pb-2 text-[10px] uppercase text-muted-foreground">
                  <span>2. Tự động cập nhật 24/7 (Watchtower - Khuyên dùng)</span>
                  <button
                    onClick={() => {
                      const cmd = `docker run -d \\\n  --name watchtower \\\n  --restart unless-stopped \\\n  -v /var/run/docker.sock:/var/run/docker.sock \\\n  containrrr/watchtower \\\n  --interval 300 \\\n  --cleanup \\\n  streamkeeper-edge`;
                      void navigator.clipboard.writeText(cmd);
                      toast.success(lang === "vi" ? "Đã sao chép lệnh Watchtower!" : "Copied Watchtower command!");
                    }}
                    className="flex items-center gap-1 text-primary hover:underline"
                  >
                    <Copy className="h-3 w-3" /> {lang === "vi" ? "Sao chép" : "Copy"}
                  </button>
                </div>
                <code>
                  docker run -d \<br />
                  &nbsp;&nbsp;--name watchtower \<br />
                  &nbsp;&nbsp;--restart unless-stopped \<br />
                  &nbsp;&nbsp;-v /var/run/docker.sock:/var/run/docker.sock \<br />
                  &nbsp;&nbsp;containrrr/watchtower \<br />
                  &nbsp;&nbsp;--interval 300 \<br />
                  &nbsp;&nbsp;--cleanup \<br />
                  &nbsp;&nbsp;streamkeeper-edge
                </code>
              </div>

              <div className="rounded-md border border-border/80 bg-surface-2/60 p-3 text-xs text-muted-foreground space-y-1.5">
                <div className="font-semibold text-foreground">
                  {lang === "vi" ? "📌 Lưu ý khi triển khai trên VPS phụ:" : "📌 Notes for Remote Deployment:"}
                </div>
                <ul className="list-disc list-inside space-y-1 text-[11px] leading-relaxed">
                  <li>
                    {lang === "vi"
                      ? "Watchtower sẽ tự động kiểm tra mỗi 5 phút và tự nâng cấp container máy phụ khi có bản build mới trên GitHub mà không cần gõ lệnh thủ công."
                      : "Watchtower automatically checks every 5 minutes and updates the edge worker container whenever new images are published."}
                  </li>
                  <li>
                    {lang === "vi"
                      ? "Bạn có thể thay đổi NODE_REGION (ví dụ: vn, sg, us, jp) để Master tự động phân bổ luồng gần nhất."
                      : "Change NODE_REGION (e.g. vn, sg, us, jp) for smart geo-distributed routing."}
                  </li>
                </ul>
              </div>
            </div>

            <div className="mt-6 flex justify-end">
              <button
                onClick={() => setShowSetupModal(false)}
                className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:bg-accent/80"
              >
                {lang === "vi" ? "Đóng" : "Close"}
              </button>
            </div>
          </div>
        </div>
      )}
      </div>
    </>
  );
}
