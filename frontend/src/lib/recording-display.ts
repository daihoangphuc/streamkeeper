import type { RecordingOut } from "@/lib/api-types";
import type { Lang } from "@/lib/i18n-config";

/**
 * Display helpers for recordings (zero runtime internal deps so standalone unit probes work directly).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type BroadcastCopy = {
  locale: string;
  monthStyle: "short" | "2-digit";
  withCreator: (creator: string) => string;
  withCreatorNoTs: (creator: string) => string;
  noCreator: string;
  noCreatorNoTs: string;
};

const BROADCAST_COPY: Record<Lang, BroadcastCopy> = {
  "zh-CN": {
    locale: "zh-CN",
    monthStyle: "2-digit",
    withCreator: (c) => `${c} 的直播`,
    withCreatorNoTs: (c) => `${c} 的直播回放`,
    noCreator: "直播回放",
    noCreatorNoTs: "直播录制",
  },
  "zh-TW": {
    locale: "zh-TW",
    monthStyle: "2-digit",
    withCreator: (c) => `${c} 的直播`,
    withCreatorNoTs: (c) => `${c} 的直播回放`,
    noCreator: "直播回放",
    noCreatorNoTs: "直播錄製",
  },
  en: {
    locale: "en-US",
    monthStyle: "short",
    withCreator: (c) => `${c} live`,
    withCreatorNoTs: (c) => `${c} livestream`,
    noCreator: "Livestream",
    noCreatorNoTs: "Livestream recording",
  },
  ja: {
    locale: "ja-JP",
    monthStyle: "2-digit",
    withCreator: (c) => `${c} のライブ`,
    withCreatorNoTs: (c) => `${c} のライブ録画`,
    noCreator: "ライブ配信",
    noCreatorNoTs: "ライブ録画",
  },
  tr: {
    locale: "tr-TR",
    monthStyle: "2-digit",
    withCreator: (c) => `${c} canlı yayını`,
    withCreatorNoTs: (c) => `${c} canlı yayın`,
    noCreator: "Canlı yayın",
    noCreatorNoTs: "Canlı yayın kaydı",
  },
  vi: {
    locale: "vi-VN",
    monthStyle: "2-digit",
    withCreator: (c) => `Phiên live của ${c}`,
    withCreatorNoTs: (c) => `Phiên live của ${c}`,
    noCreator: "Phiên phát sóng",
    noCreatorNoTs: "Bản ghi phát sóng",
  },
  pt: {
    locale: "pt-BR",
    monthStyle: "short",
    withCreator: (c) => `Live de ${c}`,
    withCreatorNoTs: (c) => `Transmissão de ${c}`,
    noCreator: "Transmissão ao vivo",
    noCreatorNoTs: "Gravação de transmissão",
  },
  ko: {
    locale: "ko-KR",
    monthStyle: "2-digit",
    withCreator: (c) => `${c} 라이브`,
    withCreatorNoTs: (c) => `${c} 라이브 녹화`,
    noCreator: "라이브 방송",
    noCreatorNoTs: "라이브 녹화",
  },
  ru: {
    locale: "ru-RU",
    monthStyle: "2-digit",
    withCreator: (c) => `Эфир ${c}`,
    withCreatorNoTs: (c) => `Трансляция ${c}`,
    noCreator: "Прямой эфир",
    noCreatorNoTs: "Запись трансляции",
  },
  ar: {
    locale: "ar",
    monthStyle: "short",
    withCreator: (c) => `بث ${c} المباشر`,
    withCreatorNoTs: (c) => `بث ${c}`,
    noCreator: "بث مباشر",
    noCreatorNoTs: "تسجيل بث مباشر",
  },
  es: {
    locale: "es-ES",
    monthStyle: "short",
    withCreator: (c) => `Directo de ${c}`,
    withCreatorNoTs: (c) => `Transmisión de ${c}`,
    noCreator: "Transmisión en vivo",
    noCreatorNoTs: "Grabación de directo",
  },
  ms: {
    locale: "ms-MY",
    monthStyle: "short",
    withCreator: (c) => `Siaran langsung ${c}`,
    withCreatorNoTs: (c) => `Rakaman langsung ${c}`,
    noCreator: "Siaran langsung",
    noCreatorNoTs: "Rakaman siaran langsung",
  },
};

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

/** True when a derived label only contains raw UUIDs (e.g. cloud segment keys "<uuid>/index.m3u8"). */
export function isUuidLikeLabel(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const segments = trimmed
    .split(/[·/]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return segments.length > 0 && segments.every((s) => UUID_RE.test(s));
}

function formatBroadcastTimestamp(iso: string | null | undefined, lang: Lang): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const copy = BROADCAST_COPY[lang] ?? BROADCAST_COPY.en;
  try {
    return new Intl.DateTimeFormat(copy.locale, {
      day: "2-digit",
      month: copy.monthStyle,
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
  lang?: Lang;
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

  const lang = opts.lang ?? "en";
  const copy = BROADCAST_COPY[lang] ?? BROADCAST_COPY.en;
  const ts = formatBroadcastTimestamp(opts.session?.started_at ?? opts.recording.created_at, lang);
  const creator =
    opts.target?.display_name?.trim() || (opts.target ? `@${opts.target.username}` : "");

  if (opts.includeCreator !== false && creator) {
    return ts ? `${copy.withCreator(creator)} · ${ts}` : copy.withCreatorNoTs(creator);
  }

  return ts ? `${copy.noCreator} · ${ts}` : copy.noCreatorNoTs;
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
