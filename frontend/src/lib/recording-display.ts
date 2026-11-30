import type { RecordingOut } from "@/lib/api-types";

/**
 * Display helpers for recordings.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function storageKeyFilename(storageKey: string): string {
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

/** True when a derived label only contains raw UUIDs (e.g. Telegram segment keys "<uuid>/index.m3u8"). */
export function isUuidLikeLabel(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const segments = trimmed
    .split(/\s*·\s*|\//)
    .map((s) => s.trim())
    .filter(Boolean);
  return segments.length > 0 && segments.every((s) => UUID_RE.test(s));
}

function formatBroadcastTimestamp(iso: string | null | undefined, lang: "vi" | "en"): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(lang === "en" ? "en-US" : "vi-VN", {
      day: "2-digit",
      month: lang === "en" ? "short" : "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 16).replace("T", " ");
  }
}

/**
 * Resolve a human-readable broadcast title for cards, lists, and the player header:
 * real live title (recording.title / session.title) -> readable storage_key -> localized date-time title.
 */
export function formatRecordingTitle(opts: {
  recording: { storage_key: string; created_at: string; title?: string | null };
  session?: { started_at?: string | null; title?: string | null } | null;
  target?: { username: string; display_name?: string | null } | null;
  lang?: "vi" | "en";
  includeCreator?: boolean;
}): string {
  const recTitle = opts.recording.title?.trim();
  if (recTitle) return recTitle;

  const sessionTitle = opts.session?.title?.trim();
  if (sessionTitle) return sessionTitle;

  const rawLabel = storageKeyLabel(opts.recording.storage_key);
  if (rawLabel && !/\.(m3u8|mp4)$/i.test(rawLabel) && !isUuidLikeLabel(rawLabel)) {
    return rawLabel;
  }

  const lang = opts.lang ?? "vi";
  const ts = formatBroadcastTimestamp(opts.session?.started_at ?? opts.recording.created_at, lang);
  const creator =
    opts.target?.display_name?.trim() || (opts.target ? `@${opts.target.username}` : "");

  if (opts.includeCreator !== false && creator) {
    if (lang === "en") {
      return ts ? `${creator} live · ${ts}` : `${creator} livestream`;
    }
    return ts ? `Phiên live của ${creator} · ${ts}` : `Phiên live của ${creator}`;
  }

  if (lang === "en") {
    return ts ? `Livestream · ${ts}` : "Livestream recording";
  }
  return ts ? `Phiên phát sóng · ${ts}` : "Bản ghi phát sóng";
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
