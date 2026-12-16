import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, RefreshCw, Server, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import {
  NodeSettingsTab,
  NodeSystemTab,
  NodeWorkloadsTab,
} from "@/components/nodes/node-detail-tabs";
import { getRegionBadge } from "@/components/nodes/region-badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { describeApiError, getNodeApiOrigin } from "@/lib/api-client";
import type { WorkerNodeDetailWithInfo, WorkerNodeWithInfo } from "@/lib/api-types";
import { fmtAgo } from "@/lib/format";
import {
  buildLinuxOneShotCommand,
  buildPaasEnvSnippet,
  buildSmolOneShotCommand,
  getEdgeInstallScriptUrl,
} from "@/lib/node-deploy-commands";
import { qk } from "@/lib/queries";
import { nodesRepository } from "@/lib/repositories/nodes";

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
  const queryClient = useQueryClient();

  const [activeTab, setActiveTab] = useState<"system" | "workloads" | "settings">("system");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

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
      toast.success("Node configuration saved!");
      setIsFormDirty(false);
      void queryClient.invalidateQueries({ queryKey: qk.workerNodes() });
      void queryClient.invalidateQueries({ queryKey: qk.workerNodeDetail(nodeId) });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const handleCopy = (text: string, key: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedKey(key);
        toast.success("Copied to clipboard!");
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedKey((curr) => (curr === key ? null : curr));
        }, 2000);
      })
      .catch(() => {
        toast.error("Failed to copy to clipboard.");
      });
  };

  if (!node) return null;

  const activeSessions = nodeDetail?.active_sessions || [];
  const sysInfo = nodeDetail?.system_info || node?.system_info;
  const os = sysInfo?.os;
  const geo = sysInfo?.geo;
  const regBadge = getRegionBadge(geo?.country_code || node.region);

  const nodeApiOrigin = getNodeApiOrigin();
  const installScriptUrl = getEdgeInstallScriptUrl();

  const dockerCmd = `docker rm -f streamkeeper-edge 2>/dev/null || true
docker pull ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest
docker run -d --name streamkeeper-edge \\
  --restart unless-stopped \\
  -e MASTER_API_URL="${nodeApiOrigin}" \\
  -e NODE_NAME="${node.node_name}" \\
  -e NODE_REGION="${node.region}" \\
  -e MAX_CONCURRENT_SLOTS=${node.max_slots} \\
  ${
    workerAuthToken
      ? `-e WORKER_AUTH_TOKEN="${workerAuthToken}" \\
  `
      : ""
  }ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest`;

  const linuxOneShotCmd = buildLinuxOneShotCommand({
    scriptUrl: installScriptUrl,
    masterApiUrl: nodeApiOrigin,
    nodeName: node.node_name,
    region: node.region,
    maxSlots: node.max_slots,
    workerAuthToken,
    maskToken: false,
  });
  const linuxOneShotDisplayCmd = buildLinuxOneShotCommand({
    scriptUrl: installScriptUrl,
    masterApiUrl: nodeApiOrigin,
    nodeName: node.node_name,
    region: node.region,
    maxSlots: node.max_slots,
    workerAuthToken,
    maskToken: true,
  });

  const paasEnvCmd = buildPaasEnvSnippet({
    masterApiUrl: nodeApiOrigin,
    nodeName: node.node_name,
    region: node.region,
    maxSlots: node.max_slots,
    workerAuthToken,
    claimPollInterval: "auto",
    includeTokenPlaceholder: true,
    maskToken: false,
  });
  const paasEnvDisplayCmd = buildPaasEnvSnippet({
    masterApiUrl: nodeApiOrigin,
    nodeName: node.node_name,
    region: node.region,
    maxSlots: node.max_slots,
    workerAuthToken,
    claimPollInterval: "auto",
    includeTokenPlaceholder: true,
    maskToken: true,
  });

  const smolOneShotCmd = buildSmolOneShotCommand({
    masterApiUrl: nodeApiOrigin,
    nodeName: node.node_name,
    region: node.region,
    maxSlots: node.max_slots,
    workerAuthToken,
    claimPollInterval: "auto",
    maskToken: false,
  });
  const smolOneShotDisplayCmd = buildSmolOneShotCommand({
    masterApiUrl: nodeApiOrigin,
    nodeName: node.node_name,
    region: node.region,
    maxSlots: node.max_slots,
    workerAuthToken,
    claimPollInterval: "auto",
    maskToken: true,
  });

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="panel-glass safe-bottom flex max-h-[92dvh] w-[calc(100vw-1.5rem)] max-w-4xl flex-col gap-0 overflow-hidden rounded-2xl border border-border-hover p-0 shadow-2xl [&>button:last-child]:hidden">
        <div className="flex items-center justify-between gap-3 border-b border-border-subtle bg-surface-2/60 px-4 py-3.5 sm:px-5 sm:py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-coral-border bg-coral-soft text-coral-text">
              <Server className="h-6 w-6" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <DialogTitle className="truncate font-mono text-base font-bold text-foreground sm:text-lg">
                  {node.node_name}
                </DialogTitle>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    node.is_online
                      ? "border border-status-live-border bg-status-live-soft text-status-live-text"
                      : "border border-destructive/30 bg-destructive/15 text-destructive"
                  }`}
                >
                  {node.is_online ? (
                    <>
                      <span className="relative flex h-2 w-2" aria-hidden="true">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-status-live opacity-75" />
                        <span className="relative inline-flex h-2 w-2 rounded-full bg-status-live" />
                      </span>
                      Online
                    </>
                  ) : (
                    <>
                      <span className="h-2 w-2 rounded-full bg-destructive" aria-hidden="true" />
                      Offline
                    </>
                  )}
                </span>
                <span className="inline-flex items-center gap-1 rounded-md border border-cobalt-border bg-cobalt-soft px-2 py-0.5 font-mono text-[11px] font-bold uppercase text-cobalt-text">
                  <span aria-hidden="true">{regBadge.flag}</span>
                  <span>{regBadge.label}</span>
                </span>
                {os?.cloud_provider ? (
                  <span className="rounded-md border border-coral-border bg-coral-soft px-2 py-0.5 text-[11px] font-semibold text-coral-text">
                    {os.cloud_provider}
                  </span>
                ) : null}
              </div>
              <DialogDescription className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{node.hostname || "unknown-host"}</span>
                {node.ip_address ? (
                  <>
                    <span aria-hidden="true">&bull;</span>
                    <span className="font-mono">{node.ip_address}</span>
                  </>
                ) : null}
                <span aria-hidden="true">&bull;</span>
                <span className="font-mono text-[11px]">Agent v{node.version || "1.0.0"}</span>
              </DialogDescription>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void refetch()}
              disabled={isFetching}
              aria-label="Refresh hardware specs"
              className="h-8 text-xs text-muted-foreground hover:text-foreground"
              title="Refresh hardware specs"
            >
              <span
                className={isFetching ? "sk-spinner mr-1 inline-flex" : "mr-1 inline-flex"}
                aria-hidden="true"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
              <span className="hidden sm:inline">Refresh</span>
            </Button>
            <Button
              type="button"
              size="iconSm"
              variant="ghost"
              onClick={onClose}
              aria-label="Close"
              className="h-9 w-9 shrink-0 rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </Button>
          </div>
        </div>

        <Tabs
          value={activeTab}
          onValueChange={(v) => setActiveTab(v as "system" | "workloads" | "settings")}
          className="flex min-h-0 flex-1 flex-col"
        >
          <TabsList
            aria-label="Node details"
            className="scroll-x flex h-auto w-full shrink-0 justify-start gap-1 rounded-none border-b border-border-subtle bg-surface/60 px-4 py-0 sm:px-5"
          >
            {[
              {
                id: "system",
                label: "🖥️ System & Hardware Specs",
              },
              {
                id: "workloads",
                label: `🎬 Active Workloads (${activeSessions.length})`,
              },
              {
                id: "settings",
                label: "⚙️ Operations & Deployment",
              },
            ].map((tab) => (
              <TabsTrigger
                key={tab.id}
                value={tab.id}
                className="touch-44 whitespace-nowrap rounded-none border-b-2 border-transparent px-3.5 py-2.5 text-xs font-medium text-muted-foreground hover:text-foreground data-[state=active]:border-primary-fill data-[state=active]:bg-transparent data-[state=active]:font-semibold data-[state=active]:text-primary data-[state=active]:shadow-none data-[state=active]:ring-0"
              >
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>

          <div className="flex-1 overflow-y-auto p-5">
            <TabsContent value="system" className="mt-0">
              <NodeSystemTab node={node} nodeDetail={nodeDetail} regBadge={regBadge} />
            </TabsContent>
            <TabsContent value="workloads" className="mt-0">
              <NodeWorkloadsTab
                activeSessions={activeSessions}
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />
            </TabsContent>
            <TabsContent value="settings" className="mt-0">
              <NodeSettingsTab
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
                linuxOneShotCmd={linuxOneShotCmd}
                linuxOneShotDisplayCmd={linuxOneShotDisplayCmd}
                paasEnvCmd={paasEnvCmd}
                paasEnvDisplayCmd={paasEnvDisplayCmd}
                smolOneShotCmd={smolOneShotCmd}
                smolOneShotDisplayCmd={smolOneShotDisplayCmd}
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />
            </TabsContent>
          </div>
        </Tabs>

        <div className="flex items-center justify-between border-t border-border-subtle bg-surface-2/50 px-5 py-3">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Clock className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              Last updated:{" "}
              {node.updated_at
                ? fmtAgo(node.updated_at)
                : node.created_at
                  ? fmtAgo(node.created_at)
                  : "N/A"}
            </span>
          </div>

          <Button size="sm" variant="outline" onClick={onClose}>
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
