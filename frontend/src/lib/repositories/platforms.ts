import type { PlatformOut } from "@/lib/api-types";
import { api } from "@/lib/api-client";
import { isMockEnabled } from "@/lib/mock/mock-config";
import { db } from "@/lib/mock/mock-db";
import { clone, mockCall } from "./mock-transport";

export const platformsRepository = {
  async list(): Promise<PlatformOut[]> {
    if (isMockEnabled()) {
      return mockCall("GET", "/api/v1/platforms", () => clone(db.platforms));
    }
    return (await api.get<PlatformOut[]>("/api/v1/platforms")).data;
  },
};
