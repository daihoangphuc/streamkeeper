import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Activity, Cpu, Globe, Plus, RefreshCw, Server } from "lucide-react";
import { Suspense, lazy, useCallback, useMemo, useState } from "react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import { AdminGuard } from "@/components/admin-guard";
import { Topbar } from "@/components/app-shell";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { KpiCard } from "@/components/kpi-card";
import { LoadError } from "@/components/load-error";
import { NodeCard } from "@/components/nodes/node-card";
import { useNodeProvisioning } from "@/components/nodes/use-node-provisioning";
import { Button } from "@/components/ui/button";
import { describeApiError } from "@/lib/api-client";
import type { WorkerNodeWithInfo } from "@/lib/api-types";
import { useLang } from "@/lib/i18n";
import { qk } from "@/lib/queries";
import { nodesRepository } from "@/lib/repositories/nodes";

const NodeDetailModal = lazy(() =>
  import("@/components/node-detail-modal").then((m) => ({ default: m.NodeDetailModal })),
);
const NodeSetupModal = lazy(() =>
  import("@/components/nodes/node-setup-modal").then((m) => ({ default: m.NodeSetupModal })),
);

function NodesGuard() {
  return (
    <AdminGuard>
      <NodesPage />
    </AdminGuard>
  );
}

export const Route = createFileRoute("/nodes")({
  head: () => ({
    meta: [{ title: "Edge Nodes — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: NodesGuard,
});

function NodesPage() {
  const lang = useLang();
  const queryClient = useQueryClient();
  const [showSetupModal, setShowSetupModal] = useState(false);
  const [selectedDetailNode, setSelectedDetailNode] = useState<WorkerNodeWithInfo | null>(null);
  const [nodeToDelete, setNodeToDelete] = useState<WorkerNodeWithInfo | null>(null);

  const openSetupModal = useCallback(() => setShowSetupModal(true), []);
  const provisioning = useNodeProvisioning(lang, openSetupModal);

  const {
    data: nodes = [],
    isLoading,
    error,
    refetch,
    isFetching,
  } = useQuery<WorkerNodeWithInfo[]>({
    queryKey: qk.workerNodes(),
    queryFn: () => nodesRepository.list(),
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    staleTime: 10_000,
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
      void queryClient.invalidateQueries({ queryKey: qk.workerNodes() });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const deleteNodeMutation = useMutation({
    mutationFn: (id: string) => nodesRepository.remove(id),
    onSuccess: () => {
      toast.success(lang === "vi" ? "Đã xóa Node" : "Node deleted");
      void queryClient.invalidateQueries({ queryKey: qk.workerNodes() });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const { mutate: mutateNode } = updateNodeMutation;
  const handleUpdateNode = useCallback(
    (patch: { id: string; status?: string; max_slots?: number }) => {
      mutateNode(patch);
    },
    [mutateNode],
  );

  const { onlineNodes, totalSlots, activeSlots, avgCpu, regionCount } = useMemo(() => {
    const online = nodes.filter((n) => n.is_online);
    const total = nodes.reduce((acc, n) => acc + (n.is_online ? n.max_slots : 0), 0);
    const active = nodes.reduce((acc, n) => acc + (n.is_online ? n.active_slots : 0), 0);
    const cpu =
      online.length > 0
        ? (online.reduce((acc, n) => acc + (n.cpu_usage_pct ?? 0), 0) / online.length).toFixed(1)
        : "0";
    const activeGeoSet = new Set(
      online
        .map((n) => (n.system_info?.geo?.country_code || n.region || "").trim().toUpperCase())
        .filter((code) => code && code !== "DEFAULT" && code !== "GLOBAL"),
    );
    const regions =
      activeGeoSet.size > 0
        ? activeGeoSet.size
        : new Set(online.map((n) => (n.region || "default").trim().toLowerCase())).size;
    return {
      onlineNodes: online,
      totalSlots: total,
      activeSlots: active,
      avgCpu: cpu,
      regionCount: regions,
    };
  }, [nodes]);

  return (
    <>
      <Topbar
        title="Edge Nodes"
        subtitle={`${nodes.length} nodes · ${onlineNodes.length} online · ${activeSlots}/${totalSlots} slots`}
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void refetch()}
              disabled={isFetching}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`}
                aria-hidden="true"
              />{" "}
              {lang === "vi" ? "Làm mới" : "Refresh"}
            </Button>
            <Button type="button" size="sm" onClick={() => setShowSetupModal(true)}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              {lang === "vi" ? "Kết nối Node" : "Add Node"}
            </Button>
          </div>
        }
      />

      <div className="page-container">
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
            value={regionCount}
            note={lang === "vi" ? "khu vực địa lý" : "geographic regions"}
            accent="signal"
          />
        </div>

        <div className="space-y-4">
          <h2 className="section-heading">
            {lang === "vi" ? "Danh sách Edge Nodes" : "Connected Worker Fleet"}
          </h2>

          {error ? (
            <div className="panel">
              <LoadError error={error} onRetry={() => void refetch()} />
            </div>
          ) : isLoading ? (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {Array.from({ length: 2 }).map((_, i) => (
                <div key={i} className="panel space-y-4 p-5">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="sk-shimmer h-10 w-10 rounded-lg" />
                      <div className="space-y-1.5">
                        <div className="sk-shimmer h-4 w-32 rounded" />
                        <div className="sk-shimmer h-3 w-24 rounded" />
                      </div>
                    </div>
                    <div className="sk-shimmer h-6 w-16 rounded-full" />
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div className="sk-shimmer h-12 rounded-md" />
                    <div className="sk-shimmer h-12 rounded-md" />
                    <div className="sk-shimmer h-12 rounded-md" />
                  </div>
                  <div className="sk-shimmer h-2 w-full rounded-full" />
                </div>
              ))}
            </div>
          ) : nodes.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-surface/50 p-10 text-center sm:p-12">
              <Server className="mx-auto h-12 w-12 text-muted-foreground/50" aria-hidden="true" />
              <h3 className="mt-4 text-base font-semibold">
                {lang === "vi" ? "Chưa có Edge Worker Node nào" : "No Edge Worker Nodes connected"}
              </h3>
              <p className="mt-1 text-sm text-muted-foreground">
                {lang === "vi"
                  ? "Kết nối thêm máy chủ phụ để mở rộng khả năng ghi đồng thời hàng trăm live stream"
                  : "Connect worker VPS to scale recording capacity across multiple servers"}
              </p>
              <Button type="button" onClick={() => setShowSetupModal(true)} className="mt-4 gap-2">
                <Plus className="h-4 w-4" aria-hidden="true" />
                {lang === "vi" ? "Xem hướng dẫn kết nối VPS" : "Setup Edge Worker"}
              </Button>
            </div>
          ) : (
            <div className="sk-fade-in grid grid-cols-1 gap-4 lg:grid-cols-2">
              {nodes.map((node) => (
                <NodeCard
                  key={node.id}
                  node={node}
                  lang={lang}
                  revoking={provisioning.revokingNodeId === node.id}
                  onSelectDetail={setSelectedDetailNode}
                  onUpdateNode={handleUpdateNode}
                  onRequestDelete={setNodeToDelete}
                  onRevoke={(id) => void provisioning.revokeNode(id)}
                  onRotate={(n) => void provisioning.rotateNode(n)}
                />
              ))}
            </div>
          )}
        </div>

        <Suspense fallback={null}>
          {showSetupModal ? (
            <NodeSetupModal
              open={showSetupModal}
              onClose={() => setShowSetupModal(false)}
              lang={lang}
              existingNodes={nodes}
              workerAuthToken={provisioning.workerAuthToken}
              setWorkerAuthToken={provisioning.setWorkerAuthToken}
              issuedNodeName={provisioning.issuedNodeName}
              provisionedOnce={provisioning.provisionedOnce}
              isProvisioningNode={provisioning.isProvisioningNode}
              customNodeName={provisioning.customNodeName}
              setCustomNodeName={provisioning.setCustomNodeName}
              customNodeRegion={provisioning.customNodeRegion}
              setCustomNodeRegion={provisioning.setCustomNodeRegion}
              customMaxSlots={provisioning.customMaxSlots}
              setCustomMaxSlots={provisioning.setCustomMaxSlots}
              onIssueToken={(overrides) => void provisioning.issueNodeToken(false, overrides)}
            />
          ) : null}

          {selectedDetailNode !== null ? (
            <NodeDetailModal
              nodeId={selectedDetailNode.id}
              initialNode={selectedDetailNode}
              existingNodes={nodes}
              isOpen
              onClose={() => setSelectedDetailNode(null)}
              workerAuthToken={provisioning.workerAuthToken}
            />
          ) : null}
        </Suspense>

        <ConfirmDialog
          open={provisioning.confirmReplaceToken}
          onOpenChange={provisioning.setConfirmReplaceToken}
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
            provisioning.setConfirmReplaceToken(false);
            void provisioning.issueNodeToken(true);
          }}
        />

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
              onSettled: () => setNodeToDelete(null),
            });
          }}
        />
      </div>
    </>
  );
}
