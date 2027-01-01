import type {
  SessionOut,
  TargetBulkCreate,
  TargetBulkCreateOut,
  TargetBulkDeleteOut,
  TargetCreate,
  TargetDeleteOut,
  TargetOut,
  TargetUpdate,
} from "@/lib/api-types";
import { api, type FetchPriority } from "@/lib/api-client";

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

  async get(
    id: string,
    options?: { userId?: string; priority?: FetchPriority },
  ): Promise<TargetOut> {
    const query = options?.userId ? { user_id: options.userId } : undefined;
    return (
      await api.get<TargetOut>(`/api/v1/targets/${id}`, { query, priority: options?.priority })
    ).data;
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

  /** Bulk-delete up to 200 targets in ONE atomic API transaction. */
  async bulkRemove(ids: string[]): Promise<TargetBulkDeleteOut> {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) {
      return {
        detail: "deleted",
        deleted_count: 0,
        purged_count: 0,
        archived_count: 0,
        not_found_count: 0,
        stopped_sessions: [],
        deleting_recordings: [],
      };
    }
    const aggregated: TargetBulkDeleteOut = {
      detail: "deleted",
      deleted_count: 0,
      purged_count: 0,
      archived_count: 0,
      not_found_count: 0,
      stopped_sessions: [],
      deleting_recordings: [],
    };
    for (let i = 0; i < uniqueIds.length; i += 200) {
      const chunk = uniqueIds.slice(i, i + 200);
      const res = (
        await api.post<TargetBulkDeleteOut>("/api/v1/targets/bulk-delete", {
          target_ids: chunk,
        })
      ).data;
      aggregated.detail = res.detail || aggregated.detail;
      aggregated.deleted_count = (aggregated.deleted_count ?? 0) + (res.deleted_count ?? 0);
      aggregated.purged_count = (aggregated.purged_count ?? 0) + (res.purged_count ?? 0);
      aggregated.archived_count = (aggregated.archived_count ?? 0) + (res.archived_count ?? 0);
      aggregated.not_found_count = (aggregated.not_found_count ?? 0) + (res.not_found_count ?? 0);
      if (res.stopped_sessions?.length) {
        aggregated.stopped_sessions = [
          ...(aggregated.stopped_sessions ?? []),
          ...res.stopped_sessions,
        ];
      }
      if (res.deleting_recordings?.length) {
        aggregated.deleting_recordings = [
          ...(aggregated.deleting_recordings ?? []),
          ...res.deleting_recordings,
        ];
      }
    }
    return aggregated;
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
