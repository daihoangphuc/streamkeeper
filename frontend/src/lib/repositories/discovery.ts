import type { DiscoverySearchQuery, ProfileSearchOut } from "@/lib/api-types";
import { API_LIMITS } from "@/lib/api-types";
import { api } from "@/lib/api-client";

/**
 * Discovery repository — GET /api/v1/discovery/search.
 */
export const discoveryRepository = {
  async search(query: DiscoverySearchQuery = {}): Promise<ProfileSearchOut> {
    const q = (query.q ?? "").slice(0, API_LIMITS.discoveryQueryMaxLength);
    const platform = query.platform ?? "tiktok";
    const limit = Math.min(
      API_LIMITS.discoveryLimit.max,
      Math.max(API_LIMITS.discoveryLimit.min, query.limit ?? API_LIMITS.discoveryLimit.max),
    );

    return (
      await api.get<ProfileSearchOut>("/api/v1/discovery/search", { query: { q, platform, limit } })
    ).data;
  },
};
