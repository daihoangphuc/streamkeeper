import type { ExportJobOut, RecordingListQuery, RecordingOut } from "@/lib/api-types";
import { api, apiUrl } from "@/lib/api-client";
import { isMockEnabled } from "@/lib/mock/mock-config";
import { db } from "@/lib/mock/mock-db";
import { isSegmented } from "@/lib/recording-display";
import { clone, httpError, mockCall, mockNotFound } from "./mock-transport";

/**
 * Recordings repository.
 * NOTE: GET /api/v1/recordings returns a bare array with no `total`, so paging
 * is offset-based only — the UI must not display a page count.
 */
export const recordingsRepository = {
  async list(query: RecordingListQuery = {}): Promise<RecordingOut[]> {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    if (isMockEnabled()) {
      return mockCall("GET", "/api/v1/recordings", () => {
        const sessionIds = new Set(
          db.sessions
            .filter((s) => !query.target_id || s.target_id === query.target_id)
            .map((s) => s.id),
        );
        const rows = db.recordings
          .filter((r) => sessionIds.has(r.session_id))
          .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
        return clone(rows.slice(offset, offset + limit));
      });
    }
    return (
      await api.get<RecordingOut[]>("/api/v1/recordings", {
        query: { target_id: query.target_id, limit, offset },
      })
    ).data;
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
    return (await api.get<RecordingOut>(`/api/v1/recordings/${id}`)).data;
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
        return { job_id: `job_${found.id.slice(0, 8)}`, status: "queued", progress: 0 };
      });
    }
    return (await api.post<ExportJobOut>(`/api/v1/recordings/${id}/export-jobs`, undefined)).data;
  },

  async getExportJob(jobId: string): Promise<ExportJobOut> {
    if (isMockEnabled()) {
      return mockCall("GET", `/api/v1/recordings/export-jobs/${jobId}`, () => ({
        job_id: jobId,
        status: "running",
        progress: 42,
      }));
    }
    return (await api.get<ExportJobOut>(`/api/v1/recordings/export-jobs/${jobId}`)).data;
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
  },
};
