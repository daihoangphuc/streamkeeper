import type {
  ExportJobOut,
  RecordingBulkDeleteOut,
  RecordingListQuery,
  RecordingOut,
} from "@/lib/api-types";
import { api, apiUrl, type FetchPriority } from "@/lib/api-client";
import { registerCachePurger } from "@/lib/query-client";

/** Cache URL thumbnail da ky theo recording id (co TTL & gioi han kich thuoc). */
type ThumbCacheEntry = { url: string | null; expiresAt: number };
const THUMB_TTL_MS = 10 * 60_000;
const THUMB_NULL_TTL_MS = 15_000;
const THUMB_CACHE_MAX = 500;

const thumbnailUrlCache = new Map<string, ThumbCacheEntry>();
const inflightThumbnails = new Map<string, Promise<string | null>>();

function getCachedThumb(id: string): string | null | undefined {
  const entry = thumbnailUrlCache.get(id);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    thumbnailUrlCache.delete(id);
    return undefined;
  }
  return entry.url;
}

function setCachedThumb(id: string, url: string | null): void {
  if (thumbnailUrlCache.has(id)) {
    thumbnailUrlCache.delete(id);
  } else if (thumbnailUrlCache.size >= THUMB_CACHE_MAX) {
    const oldest = thumbnailUrlCache.keys().next().value;
    if (oldest !== undefined) thumbnailUrlCache.delete(oldest);
  }
  thumbnailUrlCache.set(id, {
    url,
    expiresAt: Date.now() + (url ? THUMB_TTL_MS : THUMB_NULL_TTL_MS),
  });
}

registerCachePurger(() => {
  thumbnailUrlCache.clear();
  inflightThumbnails.clear();
});

function localTzOffsetForIsoDate(iso?: string): number | undefined {
  if (!iso) return undefined;
  const parts = iso.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return new Date().getTimezoneOffset();
  }
  const [y, m, d] = parts;
  return new Date(y, m - 1, d).getTimezoneOffset();
}

/**
 * Recordings repository.
 */
export const recordingsRepository = {
  async list(
    query: RecordingListQuery & {
      q?: string;
      date_from?: string;
      date_to?: string;
      scope?: "mine" | "all";
      user_id?: string;
      /** Fetch-priority hint (e.g. "low" for the detail-page sidebar). */
      priority?: FetchPriority;
    } = {},
  ): Promise<RecordingOut[]> {
    return (await recordingsRepository.listPage(query)).rows;
  },

  async listPage(
    query: RecordingListQuery & {
      q?: string;
      date_from?: string;
      date_to?: string;
      scope?: "mine" | "all";
      user_id?: string;
      priority?: FetchPriority;
    } = {},
  ): Promise<{ rows: RecordingOut[]; hasMore: boolean; total: number | null }> {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const res = await api.get<RecordingOut[]>("/api/v1/recordings", {
      query: {
        target_id: query.target_id,
        limit,
        offset,
        q: query.q?.trim() || undefined,
        date_from: query.date_from || undefined,
        date_to: query.date_to || undefined,
        tz_offset_minutes:
          query.date_from || query.date_to
            ? localTzOffsetForIsoDate(query.date_from || query.date_to)
            : undefined,
        scope: query.scope || undefined,
        user_id: query.user_id || undefined,
      },
      priority: query.priority,
    });
    const result = res.data;
    for (const r of result) {
      if (r.thumbnail_url) {
        setCachedThumb(r.id, apiUrl(r.thumbnail_url));
      }
    }
    const header = res.headers?.get("x-has-more");
    const hasMore =
      header !== null && header !== undefined ? header === "1" : result.length === limit;
    const totalHeader = res.headers?.get("x-total-count");
    let total: number | null = null;
    if (totalHeader !== null && totalHeader !== undefined && totalHeader.trim() !== "") {
      const parsedTotal = Number.parseInt(totalHeader, 10);
      if (Number.isFinite(parsedTotal) && parsedTotal >= 0) {
        total = parsedTotal;
      }
    }
    return { rows: result, hasMore, total };
  },

  async get(id: string, opts?: { priority?: FetchPriority }): Promise<RecordingOut> {
    const item = (
      await api.get<RecordingOut>(`/api/v1/recordings/${id}`, { priority: opts?.priority })
    ).data;
    if (item.thumbnail_url) {
      setCachedThumb(item.id, apiUrl(item.thumbnail_url));
    }
    return item;
  },

  /** DELETE returns 202 — deletion is asynchronous on the backend. */
  async remove(id: string): Promise<{ detail: string }> {
    return (await api.delete<{ detail: string }>(`/api/v1/recordings/${id}`)).data;
  },

  /** Bulk-delete up to 500 recordings in ONE atomic API transaction (202 Accepted). */
  async bulkRemove(ids: string[]): Promise<RecordingBulkDeleteOut> {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) {
      return {
        detail: "deletion_accepted",
        accepted_count: 0,
        queued_delete_count: 0,
        unlinked_count: 0,
        not_found_count: 0,
        deleting_recordings: [],
      };
    }
    const aggregated: RecordingBulkDeleteOut = {
      detail: "deletion_accepted",
      accepted_count: 0,
      queued_delete_count: 0,
      unlinked_count: 0,
      not_found_count: 0,
      deleting_recordings: [],
    };
    for (let i = 0; i < uniqueIds.length; i += 500) {
      const chunk = uniqueIds.slice(i, i + 500);
      const res = (
        await api.post<RecordingBulkDeleteOut>("/api/v1/recordings/bulk-delete", {
          recording_ids: chunk,
        })
      ).data;
      aggregated.accepted_count = (aggregated.accepted_count ?? 0) + (res.accepted_count ?? 0);
      aggregated.queued_delete_count =
        (aggregated.queued_delete_count ?? 0) + (res.queued_delete_count ?? 0);
      aggregated.unlinked_count = (aggregated.unlinked_count ?? 0) + (res.unlinked_count ?? 0);
      aggregated.not_found_count = (aggregated.not_found_count ?? 0) + (res.not_found_count ?? 0);
      if (res.deleting_recordings?.length) {
        aggregated.deleting_recordings = [
          ...(aggregated.deleting_recordings ?? []),
          ...res.deleting_recordings,
        ];
      }
      for (const id of chunk) {
        recordingsRepository.forgetThumbnail(id);
      }
    }
    return aggregated;
  },

  async playback(
    id: string,
    opts?: {
      prefetch?: boolean;
      startSeconds?: number;
      signal?: AbortSignal;
      priority?: FetchPriority;
    },
  ): Promise<{ url: string; format?: string; qoe_sample_rate?: number }> {
    const query: Record<string, string | boolean> = {};
    if (opts?.prefetch) query.prefetch = true;
    if (
      typeof opts?.startSeconds === "number" &&
      Number.isFinite(opts.startSeconds) &&
      opts.startSeconds > 0
    ) {
      query.start_seconds = opts.startSeconds.toFixed(2);
    }
    return (
      await api.get<{ url: string; format?: string; qoe_sample_rate?: number }>(
        `/api/v1/recordings/${id}/playback`,
        {
          query: Object.keys(query).length > 0 ? query : undefined,
          signal: opts?.signal,
          priority: opts?.priority,
        },
      )
    ).data;
  },

  /** Resolve a pre-signed/public download URL for non-segmented recordings. */
  async downloadUrl(id: string): Promise<string> {
    const res = await api.get<{ url?: string }>(`/api/v1/recordings/${id}/download`, {
      query: { redirect: false },
    });
    if (typeof res.data?.url === "string" && res.data.url) {
      return apiUrl(res.data.url);
    }
    return apiUrl(`/api/v1/recordings/${id}/download`);
  },

  /** Only HLS recordings need an export job; MP4 returns 400 per the doc. */
  async createExportJob(id: string): Promise<ExportJobOut> {
    return (await api.post<ExportJobOut>(`/api/v1/recordings/${id}/export-jobs`, undefined)).data;
  },

  async getExportJob(jobId: string): Promise<ExportJobOut> {
    return (await api.get<ExportJobOut>(`/api/v1/recordings/export-jobs/${jobId}`)).data;
  },

  /** Huy job export dang queued (BE tra 409 neu dang running). */
  async cancelExportJob(jobId: string): Promise<{ status: string }> {
    return (await api.delete<{ status: string }>(`/api/v1/recordings/export-jobs/${jobId}`)).data;
  },

  async thumbnailUrl(id: string): Promise<string | null> {
    const cached = getCachedThumb(id);
    if (cached !== undefined) return cached;

    const pending = inflightThumbnails.get(id);
    if (pending) return pending;

    const request = (async () => {
      try {
        const res = await api.get<{ url?: string }>(`/api/v1/recordings/${id}/thumbnail`, {
          query: { redirect: false },
          suppressUnauthorizedRedirect: true,
        });
        const url = typeof res.data?.url === "string" ? apiUrl(res.data.url) : null;
        setCachedThumb(id, url);
        return url;
      } catch {
        setCachedThumb(id, null);
        return null;
      } finally {
        inflightThumbnails.delete(id);
      }
    })();

    inflightThumbnails.set(id, request);
    return request;
  },

  forgetThumbnail(id?: string) {
    if (id) thumbnailUrlCache.delete(id);
    else thumbnailUrlCache.clear();
  },

  urls: {
    download: (id: string) => apiUrl(`/api/v1/recordings/${id}/download`),
    playback: (id: string) => apiUrl(`/api/v1/recordings/${id}/playback`),
    thumbnail: (id: string) => apiUrl(`/api/v1/recordings/${id}/thumbnail`),
    exportDownload: (id: string) => apiUrl(`/api/v1/recordings/${id}/export-download`),
    storyboard: (id: string) => apiUrl(`/api/v1/recordings/${id}/storyboard.vtt`),
  },
};
