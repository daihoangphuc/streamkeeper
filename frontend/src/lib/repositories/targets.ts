import type {
  SessionOut,
  TargetBulkCreate,
  TargetBulkCreateOut,
  TargetCreate,
  TargetDeleteOut,
  TargetOut,
  TargetUpdate,
} from "@/lib/api-types";
import { api } from "@/lib/api-client";

export const targetsRepository = {
  async list(options?: { scope?: "mine" | "all"; userId?: string }): Promise<TargetOut[]> {
    const query: Record<string, string> = {};
    if (options?.scope) query.scope = options.scope;
    if (options?.userId) query.user_id = options.userId;
    return (
      await api.get<TargetOut[]>("/api/v1/targets", {
        query: Object.keys(query).length > 0 ? query : undefined,
      })
    ).data;
  },

  async get(id: string, options?: { userId?: string }): Promise<TargetOut> {
    const query = options?.userId ? { user_id: options.userId } : undefined;
    return (await api.get<TargetOut>(`/api/v1/targets/${id}`, { query })).data;
  },

  async create(payload: TargetCreate): Promise<TargetOut> {
    return (await api.post<TargetOut>("/api/v1/targets", payload)).data;
  },

  async createBulk(payload: TargetBulkCreate): Promise<TargetBulkCreateOut> {
    return (await api.post<TargetBulkCreateOut>("/api/v1/targets/bulk", payload)).data;
  },

  async update(id: string, payload: TargetUpdate): Promise<TargetOut> {
    return (await api.patch<TargetOut>(`/api/v1/targets/${id}`, payload)).data;
  },

  async remove(id: string): Promise<TargetDeleteOut> {
    return (await api.delete<TargetDeleteOut>(`/api/v1/targets/${id}`)).data;
  },

  async listSessions(id: string, options?: { limit?: number }): Promise<SessionOut[]> {
    const limit = options?.limit ?? 50;
    return (await api.get<SessionOut[]>(`/api/v1/targets/${id}/sessions`, { query: { limit } }))
      .data;
  },

  async stop(id: string): Promise<{ detail: string }> {
    return (await api.post<{ detail: string }>(`/api/v1/targets/${id}/stop`, undefined)).data;
  },
};
