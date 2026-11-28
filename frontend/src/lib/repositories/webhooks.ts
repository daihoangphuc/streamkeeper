import type { WebhookCreate, WebhookOut } from "@/lib/api-types";
import { api } from "@/lib/api-client";

export const webhooksRepository = {
  async list(): Promise<WebhookOut[]> {
    return (await api.get<WebhookOut[]>("/api/v1/webhooks")).data;
  },

  async create(payload: WebhookCreate): Promise<WebhookOut> {
    return (await api.post<WebhookOut>("/api/v1/webhooks", payload)).data;
  },

  async remove(id: string): Promise<void> {
    await api.delete(`/api/v1/webhooks/${id}`, { parse: "none" });
  },
};
