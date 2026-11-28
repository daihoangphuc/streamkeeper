import type {
  SessionOut,
  TargetBulkCreate,
  TargetBulkCreateOut,
  TargetCreate,
  TargetDeleteOut,
  TargetOut,
  TargetUpdate,
} from "@/lib/api-types";
import { API_LIMITS } from "@/lib/api-types";
import { api } from "@/lib/api-client";
import { isMockEnabled } from "@/lib/mock/mock-config";
import { db, uuid } from "@/lib/mock/mock-db";
import { clone, mockCall, mockNotFound, mockValidationError } from "./mock-transport";

/**
 * Targets repository — the only way the UI touches target data.
 * Swapping mock → real backend happens here, not in components.
 */
export const targetsRepository = {
  async list(): Promise<TargetOut[]> {
    if (isMockEnabled()) {
      return mockCall("GET", "/api/v1/targets", () => clone(db.targets));
    }
    return (await api.get<TargetOut[]>("/api/v1/targets")).data;
  },

  async get(id: string): Promise<TargetOut> {
    if (isMockEnabled()) {
      return mockCall("GET", `/api/v1/targets/${id}`, () => {
        const found = db.targets.find((t) => t.id === id);
        if (!found) throw mockNotFound("error.target_not_found", "GET", `/api/v1/targets/${id}`);
        return clone(found);
      });
    }
    return (await api.get<TargetOut>(`/api/v1/targets/${id}`)).data;
  },

  async create(payload: TargetCreate): Promise<TargetOut> {
    if (isMockEnabled()) {
      return mockCall("POST", "/api/v1/targets", () => {
        const username = payload.username?.trim();
        if (!username) {
          throw mockValidationError(
            "error.target_username_required",
            "POST",
            "/api/v1/targets",
            "username",
          );
        }
        const created: TargetOut = {
          id: uuid("target", db.targets.length + Math.floor(Math.random() * 1000)),
          platform: payload.platform ?? "tiktok",
          username,
          display_name: payload.display_name ?? null,
          avatar_url: payload.avatar_url ?? null,
          status: "idle",
          quality_pref: "source",
          check_interval_seconds: 60,
          last_checked_at: null,
          last_live_at: null,
          is_live: false,
        };
        db.targets = [created, ...db.targets];
        return clone(created);
      });
    }
    return (await api.post<TargetOut>("/api/v1/targets", payload)).data;
  },

  async createBulk(payload: TargetBulkCreate): Promise<TargetBulkCreateOut> {
    if (isMockEnabled()) {
      return mockCall("POST", "/api/v1/targets/bulk", () => {
        const cleaned = Array.from(
          new Set(payload.usernames.map((u) => u.trim().replace(/^@+/, "")).filter(Boolean)),
        );
        if (cleaned.length === 0) {
          throw mockValidationError(
            "error.target_username_required",
            "POST",
            "/api/v1/targets/bulk",
            "usernames",
          );
        }
        const created: TargetOut[] = [];
        let createdCount = 0;
        let existingCount = 0;
        for (const username of cleaned) {
          const existing = db.targets.find((t) => t.username === username);
          if (existing) {
            existingCount += 1;
            created.push(clone(existing));
          } else {
            const next: TargetOut = {
              id: uuid("target", db.targets.length + Math.floor(Math.random() * 10000)),
              platform: payload.platform ?? "tiktok",
              username,
              display_name: null,
              avatar_url: null,
              status: "active",
              quality_pref: payload.quality_pref ?? "source",
              check_interval_seconds: payload.check_interval_seconds ?? 60,
              last_checked_at: null,
              last_live_at: null,
              is_live: false,
            };
            db.targets = [next, ...db.targets];
            created.push(clone(next));
            createdCount += 1;
          }
        }
        return {
          created,
          created_count: createdCount,
          existing_count: existingCount,
          quota_limit: 200,
        };
      });
    }
    return (await api.post<TargetBulkCreateOut>("/api/v1/targets/bulk", payload)).data;
  },

  async update(id: string, payload: TargetUpdate): Promise<TargetOut> {
    if (isMockEnabled()) {
      return mockCall("PATCH", `/api/v1/targets/${id}`, () => {
        const index = db.targets.findIndex((t) => t.id === id);
        if (index < 0)
          throw mockNotFound("error.target_not_found", "PATCH", `/api/v1/targets/${id}`);
        const interval = payload.check_interval_seconds;
        if (
          interval != null &&
          (interval < API_LIMITS.checkIntervalSeconds.min ||
            interval > API_LIMITS.checkIntervalSeconds.max)
        ) {
          throw mockValidationError(
            `check_interval_seconds phải nằm trong ${API_LIMITS.checkIntervalSeconds.min}..${API_LIMITS.checkIntervalSeconds.max}`,
            "PATCH",
            `/api/v1/targets/${id}`,
            "check_interval_seconds",
          );
        }
        const current = db.targets[index];
        const next: TargetOut = {
          ...current,
          status: payload.enabled == null ? current.status : payload.enabled ? "idle" : "paused",
          quality_pref: payload.quality_pref ?? current.quality_pref,
          check_interval_seconds: interval ?? current.check_interval_seconds,
          is_live: payload.enabled === false ? false : current.is_live,
        };
        db.targets = db.targets.map((t, i) => (i === index ? next : t));
        return clone(next);
      });
    }
    return (await api.patch<TargetOut>(`/api/v1/targets/${id}`, payload)).data;
  },

  async remove(id: string): Promise<TargetDeleteOut> {
    if (isMockEnabled()) {
      return mockCall("DELETE", `/api/v1/targets/${id}`, () => {
        const target = db.targets.find((t) => t.id === id);
        if (!target)
          throw mockNotFound("error.target_not_found", "DELETE", `/api/v1/targets/${id}`);

        const sessions = db.sessions.filter((s) => s.target_id === id);
        const sessionIds = new Set(sessions.map((s) => s.id));
        const recordings = db.recordings.filter((r) => sessionIds.has(r.session_id));

        // Cascade so the mock never leaves orphan sessions/recordings/webhooks.
        db.targets = db.targets.filter((t) => t.id !== id);
        db.sessions = db.sessions.filter((s) => s.target_id !== id);
        db.recordings = db.recordings.filter((r) => !sessionIds.has(r.session_id));
        db.webhooks = db.webhooks.filter((w) => w.target_id !== id);

        return {
          detail: "target deleted",
          purged: true,
          archived: false,
          stopped_sessions: sessions.filter((s) => s.status === "recording").map((s) => s.id),
          deleting_recordings: recordings.map((r) => r.id),
        };
      });
    }
    return (await api.delete<TargetDeleteOut>(`/api/v1/targets/${id}`)).data;
  },

  async listSessions(id: string, options?: { limit?: number }): Promise<SessionOut[]> {
    const limit = options?.limit ?? 50;
    if (isMockEnabled()) {
      return mockCall("GET", `/api/v1/targets/${id}/sessions`, () => {
        if (!db.targets.some((t) => t.id === id)) {
          throw mockNotFound("error.target_not_found", "GET", `/api/v1/targets/${id}/sessions`);
        }
        return clone(
          db.sessions
            .filter((s) => s.target_id === id)
            .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
            .slice(0, limit),
        );
      });
    }
    return (await api.get<SessionOut[]>(`/api/v1/targets/${id}/sessions`, { query: { limit } }))
      .data;
  },

  async stop(id: string): Promise<{ detail: string }> {
    if (isMockEnabled()) {
      return mockCall("POST", `/api/v1/targets/${id}/stop`, () => {
        if (!db.targets.some((t) => t.id === id)) {
          throw mockNotFound("error.target_not_found", "POST", `/api/v1/targets/${id}/stop`);
        }
        db.sessions = db.sessions.map((s) =>
          s.target_id === id && s.status === "recording" ? { ...s, status: "stopping" } : s,
        );
        return { detail: "stop requested" };
      });
    }
    return (await api.post<{ detail: string }>(`/api/v1/targets/${id}/stop`, undefined)).data;
  },
};
