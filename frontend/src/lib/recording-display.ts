import type { RecordingOut } from "@/lib/api-types";

/**
 * Display helpers for recordings.
 *
 * RecordingOut has no `title` and no `thumbnail_url`, so the UI derives a
 * readable label from `storage_key` instead of inventing fields.
 */

export function storageKeyFilename(storageKey: string): string {
  const parts = storageKey.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? storageKey;
}

/** e.g. "recordings/luna.streams/2026-07-20/session-4/output.mp4" -> "luna.streams · 2026-07-20 · session-4" */
export function storageKeyLabel(storageKey: string): string {
  const parts = storageKey.split("/").filter(Boolean);
  if (parts.length <= 1) return storageKey;
  const meaningful = parts.slice(parts[0] === "recordings" ? 1 : 0, -1);
  return meaningful.length > 0 ? meaningful.join(" · ") : storageKeyFilename(storageKey);
}

/** HLS recordings must be exported before they can be downloaded as MP4. */
export function isSegmented(recording: RecordingOut): boolean {
  return recording.format.toLowerCase() === "hls" || recording.storage_key.endsWith(".m3u8");
}

export function isDeleting(recording: RecordingOut): boolean {
  return recording.state === "deleting" || recording.delete_progress_total > 0;
}

export function deleteProgressPercent(recording: RecordingOut): number {
  if (recording.delete_progress_total <= 0) return 0;
  return Math.min(
    100,
    Math.round((recording.delete_progress_done / recording.delete_progress_total) * 100),
  );
}

export function indexBy<T>(items: T[], key: (item: T) => string): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) map.set(key(item), item);
  return map;
}

export function resolveTargetForRecording<TTarget extends { id: string }>(
  recording: RecordingOut,
  sessions: Map<string, { id: string; target_id: string }>,
  targets: Map<string, TTarget>,
): TTarget | null {
  const session = sessions.get(recording.session_id);
  if (!session) return null;
  return targets.get(session.target_id) ?? null;
}
