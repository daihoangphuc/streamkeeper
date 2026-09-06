import type { DiscoverySearchQuery, ProfileSearchOut } from "@/lib/api-types";
import { API_LIMITS } from "@/lib/api-types";
import { api } from "@/lib/api-client";
import { isMockEnabled } from "@/lib/mock/mock-config";
import { db } from "@/lib/mock/mock-db";
import { clone, mockCall, mockNotFound } from "./mock-transport";

/**
 * Discovery repository — GET /api/v1/discovery/search.
 * Query rules from the doc: q max_length=80, platform default 'tiktok',
 * limit between 1 and 20, unknown platform returns 404 error.platform_not_found.
 */
export const discoveryRepository = {
  async search(query: DiscoverySearchQuery = {}): Promise<ProfileSearchOut> {
    const q = (query.q ?? "").slice(0, API_LIMITS.discoveryQueryMaxLength);
    const platform = query.platform ?? "tiktok";
    const limit = Math.min(
      API_LIMITS.discoveryLimit.max,
      Math.max(API_LIMITS.discoveryLimit.min, query.limit ?? API_LIMITS.discoveryLimit.max),
    );

    if (isMockEnabled()) {
      return mockCall("GET", "/api/v1/discovery/search", () => {
        const known = db.platforms.find((p) => p.code === platform);
        if (!known) {
          throw mockNotFound("error.platform_not_found", "GET", "/api/v1/discovery/search");
        }
        const term = q.trim().toLowerCase();
        const results = db.suggestions
          .filter((s) => s.platform === platform)
          .filter(
            (s) =>
              !term ||
              s.username.includes(term) ||
              (s.display_name ?? "").toLowerCase().includes(term),
          )
          .slice(0, limit);
        return {
          query: q,
          platform,
          supported: known.is_enabled,
          cached: term.length > 0 && term.length % 2 === 0,
          degraded: false,
          results: clone(results),
        };
      });
    }

    return (
      await api.get<ProfileSearchOut>("/api/v1/discovery/search", { query: { q, platform, limit } })
    ).data;
  },
};
