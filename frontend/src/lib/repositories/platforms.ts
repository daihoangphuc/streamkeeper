import type { PlatformOut } from "@/lib/api-types";
import { api } from "@/lib/api-client";

export const platformsRepository = {
  async list(): Promise<PlatformOut[]> {
    return (await api.get<PlatformOut[]>("/api/v1/platforms")).data;
  },
};
