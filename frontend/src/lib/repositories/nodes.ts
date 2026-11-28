import type {
  NodeAuthSecretOut,
  NodeUpdate,
  WorkerNodeDetailWithInfo,
  WorkerNodeWithInfo,
} from "@/lib/api-types";
import { api } from "@/lib/api-client";

/**
 * Edge Nodes repository — data source for `/nodes`.
 */
export const nodesRepository = {
  async provision(payload: {
    node_name: string;
    region?: string;
    max_slots?: number;
  }): Promise<{ node_id: string; node_name: string; worker_token: string; expires_at: string }> {
    return (
      await api.post<{
        node_id: string;
        node_name: string;
        worker_token: string;
        expires_at: string;
      }>("/api/v1/nodes/provision", payload)
    ).data;
  },

  async revoke(id: string): Promise<void> {
    await api.post(`/api/v1/nodes/${id}/revoke`, undefined, { parse: "none" });
  },

  async rotate(id: string): Promise<{ worker_token: string; expires_at: string }> {
    return (
      await api.post<{ worker_token: string; expires_at: string }>(
        `/api/v1/nodes/${id}/rotate-token`,
        undefined,
      )
    ).data;
  },

  async list(): Promise<WorkerNodeWithInfo[]> {
    return (await api.get<WorkerNodeWithInfo[]>("/api/v1/nodes")).data;
  },

  async detail(id: string): Promise<WorkerNodeDetailWithInfo> {
    return (await api.get<WorkerNodeDetailWithInfo>(`/api/v1/nodes/${id}`)).data;
  },

  async authSecret(): Promise<NodeAuthSecretOut> {
    return (await api.get<NodeAuthSecretOut>("/api/v1/nodes/auth-secret")).data;
  },

  async update(id: string, payload: NodeUpdate): Promise<Record<string, unknown>> {
    return (await api.patch<Record<string, unknown>>(`/api/v1/nodes/${id}`, payload)).data;
  },

  async remove(id: string): Promise<void> {
    await api.delete(`/api/v1/nodes/${id}`, { parse: "none" });
  },
};
