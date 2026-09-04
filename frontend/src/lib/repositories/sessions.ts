import type { SessionOut } from "@/lib/api-types";
import { api } from "@/lib/api-client";
import { isMockEnabled } from "@/lib/mock/mock-config";
import { db } from "@/lib/mock/mock-db";
import { clone, mockCall, mockNotFound } from "./mock-transport";

/**
 * Sessions repository. The API only exposes a single-session lookup
 * (GET /api/v1/sessions/{session_id}); `getMany` is a client-side fan-out used
 * to join recordings back to their target.
 */
export const sessionsRepository = {
  async get(id: string): Promise<SessionOut> {
    if (isMockEnabled()) {
      return mockCall("GET", `/api/v1/sessions/${id}`, () => {
        const found = db.sessions.find((s) => s.id === id);
        if (!found) throw mockNotFound("error.session_not_found", "GET", `/api/v1/sessions/${id}`);
        return clone(found);
      });
    }
    return (await api.get<SessionOut>(`/api/v1/sessions/${id}`)).data;
  },

  async getMany(ids: string[]): Promise<SessionOut[]> {
    if (ids.length === 0) return [];
    if (isMockEnabled()) {
      return mockCall("GET", "/api/v1/sessions/{session_id}", () =>
        clone(db.sessions.filter((s) => ids.includes(s.id))),
      );
    }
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
