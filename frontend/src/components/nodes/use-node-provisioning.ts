import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import { describeApiError } from "@/lib/api-client";
import type { WorkerNodeWithInfo } from "@/lib/api-types";
import type { Lang } from "@/lib/i18n";
import { qk } from "@/lib/queries";
import { nodesRepository } from "@/lib/repositories/nodes";

export type IssueTokenOverrides = {
  nodeName?: string;
  region?: string;
  maxSlots?: number;
};

export function useNodeProvisioning(lang: Lang, onOpenSetupModal: () => void) {
  const queryClient = useQueryClient();
  const [workerAuthToken, setWorkerAuthToken] = useState("");
  const [provisionedOnce, setProvisionedOnce] = useState(false);
  const [issuedNodeName, setIssuedNodeName] = useState("");
  const [isProvisioningNode, setIsProvisioningNode] = useState(false);
  const [confirmReplaceToken, setConfirmReplaceToken] = useState(false);
  const [revokingNodeId, setRevokingNodeId] = useState<string | null>(null);
  const [customNodeName, setCustomNodeName] = useState("");
  const [customNodeRegion, setCustomNodeRegion] = useState("");
  const [customMaxSlots, setCustomMaxSlots] = useState(10);
  const pendingOverridesRef = useState<{ current: IssueTokenOverrides | undefined }>({
    current: undefined,
  })[0];

  const issueNodeToken = useCallback(
    async (replaceDisplayedToken = false, overrides?: IssueTokenOverrides) => {
      if (overrides) {
        pendingOverridesRef.current = overrides;
      }
      const eff = overrides ?? pendingOverridesRef.current;
      const effName = (eff?.nodeName ?? customNodeName).trim();
      const effRegion = (eff?.region ?? customNodeRegion).trim();
      const effSlots = eff?.maxSlots ?? customMaxSlots;

      if (provisionedOnce && workerAuthToken.trim() && !replaceDisplayedToken) {
        setConfirmReplaceToken(true);
        return;
      }
      if (eff) {
        if (eff.nodeName !== undefined) setCustomNodeName(eff.nodeName);
        if (eff.region !== undefined) setCustomNodeRegion(eff.region);
        if (eff.maxSlots !== undefined) setCustomMaxSlots(eff.maxSlots);
      }
      const nodeName = effName || `edge-${crypto.randomUUID().slice(0, 8)}`;
      setIsProvisioningNode(true);
      try {
        const result = await nodesRepository.provision({
          node_name: nodeName,
          region: effRegion || "default",
          max_slots: Math.max(1, Math.min(100, effSlots || 5)),
        });
        pendingOverridesRef.current = undefined;
        setIssuedNodeName(result.node_name);
        setCustomNodeName("");
        setWorkerAuthToken(result.worker_token);
        setProvisionedOnce(true);
        await queryClient.invalidateQueries({ queryKey: qk.workerNodes() });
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
    },
    [
      customMaxSlots,
      customNodeName,
      customNodeRegion,
      lang,
      pendingOverridesRef,
      provisionedOnce,
      queryClient,
      workerAuthToken,
    ],
  );

  const revokeNode = useCallback(
    async (id: string) => {
      setRevokingNodeId(id);
      try {
        await nodesRepository.revoke(id);
        await queryClient.invalidateQueries({ queryKey: qk.workerNodes() });
        toast.success(lang === "vi" ? "Đã thu hồi token node" : "Node token revoked");
      } catch (err) {
        toast.error(describeApiError(err).message);
      } finally {
        setRevokingNodeId(null);
      }
    },
    [lang, queryClient],
  );

  const rotateNode = useCallback(
    async (node: WorkerNodeWithInfo) => {
      try {
        const result = await nodesRepository.rotate(node.id);
        setWorkerAuthToken(result.worker_token);
        setIssuedNodeName(node.node_name);
        setCustomNodeName("");
        setCustomNodeRegion(node.region);
        setCustomMaxSlots(node.max_slots);
        setProvisionedOnce(true);
        onOpenSetupModal();
        toast.success(
          lang === "vi"
            ? "Token mới hiển thị một lần trong hướng dẫn. Cập nhật cấu hình và khởi động lại node."
            : "The new token is shown once in setup. Update the worker config and restart it.",
        );
      } catch (err) {
        toast.error(describeApiError(err).message);
      }
    },
    [lang, onOpenSetupModal],
  );

  return {
    workerAuthToken,
    setWorkerAuthToken,
    provisionedOnce,
    issuedNodeName,
    isProvisioningNode,
    confirmReplaceToken,
    setConfirmReplaceToken,
    revokingNodeId,
    customNodeName,
    setCustomNodeName,
    customNodeRegion,
    setCustomNodeRegion,
    customMaxSlots,
    setCustomMaxSlots,
    issueNodeToken,
    revokeNode,
    rotateNode,
  };
}
