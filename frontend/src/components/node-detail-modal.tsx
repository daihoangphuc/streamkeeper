import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, RefreshCw, Server, X } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import {
  NodeSettingsTab,
  NodeSystemTab,
  NodeWorkloadsTab,
} from "@/components/nodes/node-detail-tabs";
import { getRegionBadge } from "@/components/nodes/region-badge";
import { Button } from "@/components/ui/button";
import { describeApiError, getNodeApiOrigin } from "@/lib/api-client";
import type { WorkerNodeDetailWithInfo, WorkerNodeWithInfo } from "@/lib/api-types";
import { fmtAgo } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { qk } from "@/lib/queries";
import { nodesRepository } from "@/lib/repositories";

type WorkerNode = WorkerNodeWithInfo;
type WorkerNodeDetail = WorkerNodeDetailWithInfo;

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
  const isVi = lang === "vi";
  const queryClient = useQueryClient();

  const [activeTab, setActiveTab] = useState<"system" | "workloads" | "settings">("system");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [editStatus, setEditStatus] = useState<string>("online");
  const [editRegion, setEditRegion] = useState<string>("default");
  const [editMaxSlots, setEditMaxSlots] = useState<number>(5);
  const [isFormDirty, setIsFormDirty] = useState<boolean>(false);

  const {
    data: nodeDetail,
    refetch,
    isFetching,
  } = useQuery<WorkerNodeDetail>({
    queryKey: qk.workerNodeDetail(nodeId),
    queryFn: async () => {
      if (!nodeId) throw new Error("No nodeId");
      return nodesRepository.detail(nodeId);
    },
    enabled: Boolean(nodeId && isOpen),
    refetchInterval: isOpen ? 5000 : false,
    staleTime: 4000,
  });

  const node = nodeDetail || initialNode;

  useEffect(() => {
    if (node) {
      setEditStatus(node.status || "online");
      setEditRegion(node.region || "default");
      setEditMaxSlots(node.max_slots || 5);
      setIsFormDirty(false);
    }
    // The form must reset only when these primitive fields change; depending on
    // the node object identity would wipe unsaved edits on the 5s refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

      return nodesRepository.update(nodeId, payload);
    },
    onSuccess: () => {
      toast.success(isVi ? "Cập nhật cấu hình Node thành công!" : "Node configuration saved!");
      setIsFormDirty(false);
      void queryClient.invalidateQueries({ queryKey: qk.workerNodes() });
      void queryClient.invalidateQueries({ queryKey: qk.workerNodeDetail(nodeId) });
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

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen || !node) return null;

  const activeSessions = nodeDetail?.active_sessions || [];
  const sysInfo = nodeDetail?.system_info || node?.system_info;
  const os = sysInfo?.os;
  const geo = sysInfo?.geo;
  const regBadge = getRegionBadge(geo?.country_code || node.region);

  const dockerCmd = `docker rm -f streamkeeper-edge 2>/dev/null || true
docker run -d --name streamkeeper-edge \
  --restart unless-stopped \
  -e MASTER_API_URL="${getNodeApiOrigin()}" \
  -e NODE_NAME="${node.node_name}" \
  -e NODE_REGION="${node.region}" \
  -e MAX_CONCURRENT_SLOTS=${node.max_slots} \
  ${
    workerAuthToken
      ? `-e WORKER_AUTH_TOKEN="${workerAuthToken}" \
  `
      : ""
  }ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest \
  python -m apps.edge_worker.main`;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="node-detail-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 sm:p-4 backdrop-blur-md animate-in fade-in duration-200"
    >
      <div className="safe-bottom flex max-h-[92dvh] w-full max-w-4xl flex-col overflow-hidden overscroll-contain rounded-2xl border border-border bg-surface shadow-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-border bg-surface-2/50 px-4 py-3 sm:px-5 sm:py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary border border-primary/25">
              <Server className="h-6 w-6" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3
                  id="node-detail-modal-title"
                  className="text-base sm:text-lg font-bold text-foreground font-mono truncate"
                >
                  {node.node_name}
                </h3>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    node.is_online
                      ? "bg-success/15 text-success border border-success/25"
                      : "bg-destructive/15 text-destructive border border-destructive/25"
                  }`}
                >
                  {node.is_online ? (
                    <>
                      <span className="relative flex h-2 w-2">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-success opacity-75"></span>
                        <span className="relative inline-flex rounded-full h-2 w-2 bg-success"></span>
                      </span>
                      {isVi ? "Trực tuyến (Online)" : "Online"}
                    </>
                  ) : (
                    <>
                      <span className="h-2 w-2 rounded-full bg-destructive" />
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

          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void refetch()}
              disabled={isFetching}
              aria-label={isVi ? "Làm mới dữ liệu phần cứng" : "Refresh hardware specs"}
              className="h-8 text-xs text-muted-foreground hover:text-foreground"
              title={isVi ? "Làm mới dữ liệu phần cứng" : "Refresh hardware specs"}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 mr-1 ${isFetching ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span className="hidden sm:inline">{isVi ? "Làm mới" : "Refresh"}</span>
            </Button>
            <Button
              type="button"
              size="iconSm"
              variant="ghost"
              onClick={onClose}
              aria-label={isVi ? "Đóng" : "Close"}
              className="h-9 w-9 shrink-0 rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </Button>
          </div>
        </div>

        <div
          role="tablist"
          aria-label={isVi ? "Chi tiết node" : "Node details"}
          className="scroll-x flex gap-1 border-b border-border bg-background/50 px-4 sm:px-5"
        >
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
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              onClick={() => setActiveTab(tab.id as "system" | "workloads" | "settings")}
              className={`touch-44 border-b-2 px-3.5 py-2.5 text-xs font-medium whitespace-nowrap transition-colors ${
                activeTab === tab.id
                  ? "border-primary text-primary font-semibold"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {activeTab === "system" && (
            <NodeSystemTab node={node} nodeDetail={nodeDetail} isVi={isVi} regBadge={regBadge} />
          )}
          {activeTab === "workloads" && (
            <NodeWorkloadsTab
              activeSessions={activeSessions}
              isVi={isVi}
              copiedKey={copiedKey}
              onCopy={handleCopy}
            />
          )}
          {activeTab === "settings" && (
            <NodeSettingsTab
              isVi={isVi}
              editStatus={editStatus}
              setEditStatus={setEditStatus}
              editRegion={editRegion}
              setEditRegion={setEditRegion}
              editMaxSlots={editMaxSlots}
              setEditMaxSlots={setEditMaxSlots}
              isFormDirty={isFormDirty}
              setIsFormDirty={setIsFormDirty}
              isSaving={updateNodeMutation.isPending}
              onSave={() => {
                updateNodeMutation.mutate({
                  status: editStatus,
                  region: editRegion,
                  max_slots: editMaxSlots,
                });
              }}
              dockerCmd={dockerCmd}
              copiedKey={copiedKey}
              onCopy={handleCopy}
            />
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border bg-surface-2/40 px-5 py-3">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Clock className="h-3.5 w-3.5" />
            <span>
              {isVi ? "Cập nhật lần cuối:" : "Last updated:"}{" "}
              {node.updated_at
                ? fmtAgo(node.updated_at)
                : node.created_at
                  ? fmtAgo(node.created_at)
                  : "N/A"}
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
