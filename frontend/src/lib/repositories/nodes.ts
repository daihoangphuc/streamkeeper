import type {
  NodeAuthSecretOut,
  NodeUpdate,
  WorkerNodeDetailWithInfo,
  WorkerNodeWithInfo,
} from "@/lib/api-types";
import { api } from "@/lib/api-client";
import { isMockEnabled } from "@/lib/mock/mock-config";
import { db } from "@/lib/mock/mock-db";
import { clone, mockCall, mockNotFound } from "./mock-transport";

/** Trạng thái active của recording session, khớp BE (`_ACTIVE_STATES`). */
const ACTIVE_SESSION_STATES = new Set(["pending", "claimed", "recording", "finalizing"]);

/**
 * Edge Nodes repository — nguồn dữ liệu duy nhất của trang /nodes.
 *
 * Endpoint thật: /api/v1/nodes (register/heartbeat/claim-job… là các đường
 * edge-worker tự gọi, không đi qua console nên không nằm ở đây).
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
    if (isMockEnabled()) {
      return mockCall("GET", "/api/v1/nodes", () => clone(db.nodes));
    }
    return (await api.get<WorkerNodeWithInfo[]>("/api/v1/nodes")).data;
  },

  async detail(id: string): Promise<WorkerNodeDetailWithInfo> {
    if (isMockEnabled()) {
      return mockCall("GET", `/api/v1/nodes/${id}`, () => {
        const node = db.nodes.find((n) => n.id === id);
        if (!node) throw mockNotFound("error.node_not_found", "GET", `/api/v1/nodes/${id}`);

        const owned = db.sessions.filter(
          (s) => s.worker_id === node.node_name && ACTIVE_SESSION_STATES.has(s.status),
        );
        const recentCompleted = db.sessions.filter(
          (s) => s.worker_id === node.node_name && s.status === "finished",
        ).length;

        const detail: WorkerNodeDetailWithInfo = {
          ...node,
          active_sessions: owned.map((s) => {
            const target = db.targets.find((t) => t.id === s.target_id);
            const startedMs = s.started_at ? new Date(s.started_at).getTime() : null;
            return {
              session_id: s.id,
              target_id: s.target_id,
              target_username: target?.username ?? null,
              platform_code: target?.platform ?? null,
              status: s.status,
              phase: null,
              started_at: s.started_at,
              duration_seconds:
                startedMs !== null
                  ? Math.max(0, Math.round((Date.now() - startedMs) / 1000))
                  : null,
              progress_done: 0,
              progress_total: 0,
              progress_bytes_done: 0,
            };
          }),
          recent_completed_count: recentCompleted,
          env_config: {
            NODE_NAME: node.node_name,
            NODE_REGION: node.region,
            MAX_CONCURRENT_SLOTS: node.max_slots,
            HEARTBEAT_INTERVAL: 10,
            SCRATCH_DIR: "/tmp/streamkeeper-edge",
            EDGE_NODE_SCOPED_TOKENS: true,
          },
        };
        return clone(detail);
      });
    }
    return (await api.get<WorkerNodeDetailWithInfo>(`/api/v1/nodes/${id}`)).data;
  },

  async authSecret(): Promise<NodeAuthSecretOut> {
    if (isMockEnabled()) {
      // Mock "đã cấu hình" để UI đúng luồng kiểm tra fingerprint. Fingerprint
      // là 12 hex đầu của SHA-256("mock-edge-secret") — chỉ để đối chiếu.
      return mockCall("GET", "/api/v1/nodes/auth-secret", () => ({
        auth_token: "mock…",
        fingerprint: "3b6c9f1a4d28",
        is_configured: true,
      }));
    }
    return (await api.get<NodeAuthSecretOut>("/api/v1/nodes/auth-secret")).data;
  },

  async update(id: string, payload: NodeUpdate): Promise<Record<string, unknown>> {
    if (isMockEnabled()) {
      return mockCall("PATCH", `/api/v1/nodes/${id}`, () => {
        const node = db.nodes.find((n) => n.id === id);
        if (!node) throw mockNotFound("error.node_not_found", "PATCH", `/api/v1/nodes/${id}`);
        if (payload.status !== undefined && payload.status !== null) {
          node.status = payload.status;
          node.is_online = node.status !== "offline";
        }
        if (payload.max_slots !== undefined && payload.max_slots !== null) {
          node.max_slots = payload.max_slots;
        }
        if (payload.region !== undefined && payload.region !== null) {
          node.region = payload.region;
        }
        node.updated_at = new Date().toISOString();
        return { status: "ok", node_id: node.id, current_status: node.status };
      });
    }
    return (await api.patch<Record<string, unknown>>(`/api/v1/nodes/${id}`, payload)).data;
  },

  async remove(id: string): Promise<void> {
    if (isMockEnabled()) {
      await mockCall("DELETE", `/api/v1/nodes/${id}`, () => {
        if (!db.nodes.some((n) => n.id === id)) {
          throw mockNotFound("error.node_not_found", "DELETE", `/api/v1/nodes/${id}`);
        }
        db.nodes = db.nodes.filter((n) => n.id !== id);
        return null;
      });
      return;
    }
    await api.delete(`/api/v1/nodes/${id}`, { parse: "none" });
  },
};
