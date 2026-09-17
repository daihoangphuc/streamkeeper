import type { ExportJobOut, RecordingListQuery, RecordingOut } from "@/lib/api-types";
import { api, apiUrl } from "@/lib/api-client";
import { isMockEnabled } from "@/lib/mock/mock-config";
import { db } from "@/lib/mock/mock-db";
import { isSegmented } from "@/lib/recording-display";
import { clone, httpError, mockCall, mockNotFound } from "./mock-transport";

/** Cache URL thumbnail da ky theo recording id (tranh goi lai moi lan render). */
const thumbnailUrlCache = new Map<string, string | null>();
const inflightThumbnails = new Map<string, Promise<string | null>>();

/**
 * Recordings repository.
 * NOTE: GET /api/v1/recordings returns a bare array with no `total`, so paging
 * is offset-based only — the UI must not display a page count.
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

  /**
   * List kem hasMore tu header X-Has-More (BE query limit+1 roi cat).
   * Fallback: neu thieu header (BE cu / mock) thi doan hasMore = rows.length === limit.
   */
  async listPage(
    query: RecordingListQuery & {
      q?: string;
      date_from?: string;
      date_to?: string;
    } = {},
  ): Promise<{ rows: RecordingOut[]; hasMore: boolean }> {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    if (isMockEnabled()) {
      const rows = await mockCall("GET", "/api/v1/recordings", () => {
        const sessionIds = new Set(
          db.sessions
            .filter((s) => !query.target_id || s.target_id === query.target_id)
            .map((s) => s.id),
        );
        // Mirror hanh vi loc cua BE (q khop storage_key HOAC username,
        // date_from/to theo ngay YYYY-MM-DD) de search mock/that giong nhau.
        const needle = query.q?.trim().toLowerCase() || "";
        const all = db.recordings
          .filter((r) => sessionIds.has(r.session_id))
          .filter((r) => {
            if (!needle) return true;
            const session = db.sessions.find((s) => s.id === r.session_id);
            const target = session ? db.targets.find((t) => t.id === session.target_id) : undefined;
            return (
              r.storage_key.toLowerCase().includes(needle) ||
              (target?.username ?? "").toLowerCase().includes(needle)
            );
          })
          .filter((r) => {
            const day = r.created_at.slice(0, 10);
            if (query.date_from && day < query.date_from) return false;
            if (query.date_to && day > query.date_to) return false;
            return true;
          })
          .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
        return clone(all.slice(offset, offset + limit));
      });
      return { rows, hasMore: rows.length === limit };
    }
    const res = await api.get<RecordingOut[]>("/api/v1/recordings", {
      // Filter q/date lam o BE: truoc day FE chi loc trong 50 dong vua tai
      // nen search theo username/storage_key khong thay ban ghi o trang khac.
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
    if (isMockEnabled()) {
      return mockCall("GET", `/api/v1/recordings/${id}`, () => {
        const found = db.recordings.find((r) => r.id === id);
        if (!found)
          throw mockNotFound("error.recording_not_found", "GET", `/api/v1/recordings/${id}`);
        return clone(found);
      });
    }
    const item = (await api.get<RecordingOut>(`/api/v1/recordings/${id}`)).data;
    if (item.thumbnail_url) {
      thumbnailUrlCache.set(item.id, apiUrl(item.thumbnail_url));
    }
    return item;
  },

  /** DELETE returns 202 — deletion is asynchronous on the backend. */
  async remove(id: string): Promise<{ detail: string }> {
    if (isMockEnabled()) {
      return mockCall("DELETE", `/api/v1/recordings/${id}`, () => {
        const found = db.recordings.find((r) => r.id === id);
        if (!found)
          throw mockNotFound("error.recording_not_found", "DELETE", `/api/v1/recordings/${id}`);
        db.recordings = db.recordings.map((r) =>
          r.id === id
            ? { ...r, state: "deleting", delete_progress_done: 0, delete_progress_total: 10 }
            : r,
        );
        return { detail: "accepted" };
      });
    }
    return (await api.delete<{ detail: string }>(`/api/v1/recordings/${id}`)).data;
  },

  async playback(id: string): Promise<{ url: string; format?: string }> {
    return (await api.get<{ url: string; format?: string }>(`/api/v1/recordings/${id}/playback`))
      .data;
  },

  /** Only HLS recordings need an export job; MP4 returns 400 per the doc. */
  async createExportJob(id: string): Promise<ExportJobOut> {
    if (isMockEnabled()) {
      return mockCall("POST", `/api/v1/recordings/${id}/export-jobs`, () => {
        const found = db.recordings.find((r) => r.id === id);
        if (!found)
          throw mockNotFound(
            "error.recording_not_found",
            "POST",
            `/api/v1/recordings/${id}/export-jobs`,
          );
        if (!isSegmented(found)) {
          throw httpError(
            400,
            "only HLS recordings need export",
            "POST",
            `/api/v1/recordings/${id}/export-jobs`,
          );
        }
        return {
          job_id: `job_${found.id.slice(0, 8)}`,
          state: "queued",
          phase: "queued",
          percent: 0,
          queue_position: 0,
          cached: false,
        };
      });
    }
    return (await api.post<ExportJobOut>(`/api/v1/recordings/${id}/export-jobs`, undefined)).data;
  },

  async getExportJob(jobId: string): Promise<ExportJobOut> {
    if (isMockEnabled()) {
      return mockCall("GET", `/api/v1/recordings/export-jobs/${jobId}`, () => ({
        job_id: jobId,
        state: "running",
        phase: "remuxing",
        percent: 42,
        queue_position: 0,
        download_url: null,
        cached: false,
      }));
    }
    return (await api.get<ExportJobOut>(`/api/v1/recordings/export-jobs/${jobId}`)).data;
  },

  /** Huy job export dang queued (BE tra 409 neu dang running). */
  async cancelExportJob(jobId: string): Promise<{ status: string }> {
    if (isMockEnabled()) {
      return mockCall("DELETE", `/api/v1/recordings/export-jobs/${jobId}`, () => ({
        status: "ok",
      }));
    }
    return (await api.delete<{ status: string }>(`/api/v1/recordings/export-jobs/${jobId}`)).data;
  },

  /**
   * Lay URL thumbnail dung duoc trong the <img>.
   *
   * `GET /api/v1/recordings/{id}/thumbnail` doi header Authorization, ma the
   * <img> thi khong bao gio gui header -> anh luon 401 va hien placeholder.
   * Backend co san che do `?redirect=false` tra ve {"url": "/media/..."} da ky
   * san (public, khong can header). Ta goi qua api client (co Bearer) roi dung
   * URL ky san do lam src. Ket qua duoc cache theo id de danh sach khong ban
   * pha backend moi lan re-render.
   */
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

  /** Xoa cache thumbnail (chu ky het han hoac recording bi xoa). */
  forgetThumbnail(id?: string) {
    if (id) thumbnailUrlCache.delete(id);
    else thumbnailUrlCache.clear();
  },

  /**
   * Media links are plain backend URLs (the backend signs them itself).
   * No signed URL is ever fabricated on the client.
   */
  urls: {
    download: (id: string) => apiUrl(`/api/v1/recordings/${id}/download`),
    playback: (id: string) => apiUrl(`/api/v1/recordings/${id}/playback`),
    thumbnail: (id: string) => apiUrl(`/api/v1/recordings/${id}/thumbnail`),
    exportDownload: (id: string) => apiUrl(`/api/v1/recordings/${id}/export-download`),
    storyboard: (id: string) => apiUrl(`/api/v1/recordings/${id}/storyboard.vtt`),
  },
};
