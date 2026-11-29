import type { ExportJobOut, RecordingListQuery, RecordingOut } from "@/lib/api-types";
import { api, apiUrl } from "@/lib/api-client";
import { registerCachePurger } from "@/lib/query-client";

/** Cache URL thumbnail da ky theo recording id (tranh goi lai moi lan render). */
const thumbnailUrlCache = new Map<string, string | null>();
const inflightThumbnails = new Map<string, Promise<string | null>>();

registerCachePurger(() => {
  thumbnailUrlCache.clear();
  inflightThumbnails.clear();
});

/**
 * Recordings repository.
 */
export const recordingsRepository = {
  async list(
    query: RecordingListQuery & {
      q?: string;
      date_from?: string;
      date_to?: string;
    } = {},
  ): Promise<RecordingOut[]> {
    return (await recordingsRepository.listPage(query)).rows;
  },

  async listPage(
    query: RecordingListQuery & {
      q?: string;
      date_from?: string;
      date_to?: string;
    } = {},
  ): Promise<{ rows: RecordingOut[]; hasMore: boolean }> {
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
      },
    });
    const result = res.data;
    for (const r of result) {
      if (r.thumbnail_url) {
        thumbnailUrlCache.set(r.id, apiUrl(r.thumbnail_url));
      }
    }
    const header = res.headers?.get("x-has-more");
    const hasMore =
      header !== null && header !== undefined ? header === "1" : result.length === limit;
    return { rows: result, hasMore };
  },

  async get(id: string): Promise<RecordingOut> {
    const item = (await api.get<RecordingOut>(`/api/v1/recordings/${id}`)).data;
    if (item.thumbnail_url) {
      thumbnailUrlCache.set(item.id, apiUrl(item.thumbnail_url));
    }
    return item;
  },

  /** DELETE returns 202 — deletion is asynchronous on the backend. */
  async remove(id: string): Promise<{ detail: string }> {
    return (await api.delete<{ detail: string }>(`/api/v1/recordings/${id}`)).data;
  },

  async playback(
    id: string,
    opts?: { prefetch?: boolean },
  ): Promise<{ url: string; format?: string }> {
    return (
      await api.get<{ url: string; format?: string }>(`/api/v1/recordings/${id}/playback`, {
        query: opts?.prefetch ? { prefetch: true } : undefined,
      })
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
    const cached = thumbnailUrlCache.get(id);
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
        thumbnailUrlCache.set(id, url);
        return url;
      } catch {
        thumbnailUrlCache.set(id, null);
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
