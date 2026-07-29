import type { WebhookCreate, WebhookOut } from "@/lib/api-types";
import { api } from "@/lib/api-client";
import { isMockEnabled } from "@/lib/mock/mock-config";
import { db, uuid } from "@/lib/mock/mock-db";
import { clone, mockCall, mockNotFound, mockValidationError } from "./mock-transport";

/**
 * Webhooks repository.
 * The API documents only GET / POST / DELETE — there is no PATCH, so the UI
 * cannot offer an enable/disable toggle.
 */
export const webhooksRepository = {
  async list(): Promise<WebhookOut[]> {
    if (isMockEnabled()) {
      return mockCall("GET", "/api/v1/webhooks", () => clone(db.webhooks));
    }
    return (await api.get<WebhookOut[]>("/api/v1/webhooks")).data;
  },

  async create(payload: WebhookCreate): Promise<WebhookOut> {
    if (isMockEnabled()) {
      return mockCall("POST", "/api/v1/webhooks", () => {
        let valid = false;
        try {
          const parsed = new URL(payload.url);
          valid = parsed.protocol === "http:" || parsed.protocol === "https:";
        } catch {
          valid = false;
        }
        if (!valid) {
          throw mockValidationError(
            "url phải là HttpUrl hợp lệ",
            "POST",
            "/api/v1/webhooks",
            "url",
          );
        }
        if (!payload.event_types || payload.event_types.length === 0) {
          throw mockValidationError(
            "event_types không được rỗng",
            "POST",
            "/api/v1/webhooks",
            "event_types",
          );
        }
        if (payload.target_id && !db.targets.some((t) => t.id === payload.target_id)) {
          throw mockValidationError(
            "target_id không tồn tại",
            "POST",
            "/api/v1/webhooks",
            "target_id",
          );
        }
        // `secret` is accepted by WebhookCreate but never returned by WebhookOut.
        const created: WebhookOut = {
          id: uuid("webhook", db.webhooks.length + Math.floor(Math.random() * 1000)),
          url: payload.url,
          event_types: [...payload.event_types],
          target_id: payload.target_id ?? null,
          is_enabled: true,
        };
        db.webhooks = [created, ...db.webhooks];
        return clone(created);
      });
    }
    return (await api.post<WebhookOut>("/api/v1/webhooks", payload)).data;
  },

  async remove(id: string): Promise<void> {
    if (isMockEnabled()) {
      await mockCall("DELETE", `/api/v1/webhooks/${id}`, () => {
        if (!db.webhooks.some((w) => w.id === id)) {
          throw mockNotFound("error.webhook_not_found", "DELETE", `/api/v1/webhooks/${id}`);
        }
        db.webhooks = db.webhooks.filter((w) => w.id !== id);
        return null;
      });
      return;
    }
    await api.delete(`/api/v1/webhooks/${id}`, { parse: "none" });
  },
};
