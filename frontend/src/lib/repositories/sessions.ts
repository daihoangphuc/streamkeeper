import type { SessionOut } from "@/lib/api-types";
import { api, type FetchPriority } from "@/lib/api-client";

/**
 * Sessions repository.
 */
export const sessionsRepository = {
  async get(
    id: string,
    options?: { scope?: "mine" | "all"; priority?: FetchPriority },
  ): Promise<SessionOut> {
    return (
      await api.get<SessionOut>(`/api/v1/sessions/${id}`, {
        query: options?.scope ? { scope: options.scope } : undefined,
        priority: options?.priority,
      })
    ).data;
  },

  async getMany(ids: string[]): Promise<SessionOut[]> {
    if (ids.length === 0) return [];
    const uniqueIds = [...new Set(ids)];
    const chunkSize = 50;
    const chunks: string[][] = [];
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      chunks.push(uniqueIds.slice(i, i + chunkSize));
    }
    const results = await Promise.allSettled(
      chunks.map((chunk) =>
        api.get<SessionOut[]>(`/api/v1/sessions?ids=${encodeURIComponent(chunk.join(","))}`),
      ),
    );
    return results.flatMap((r) => (r.status === "fulfilled" ? r.value.data : []));
  },
};
