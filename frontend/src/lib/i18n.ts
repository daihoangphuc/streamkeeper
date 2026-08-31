/**
 * i18n toi gian cho StreamKeeper console (khong dependency).
 *
 * LY DO TON TAI: toan bo UI truoc day tron EN/VI co dinh (vi du cung mot file
 * co "Live now" ben canh "Chưa có bản ghi nào."). Backend da co he t() voi
 * locales/, FE thi khong co he nao — module nay dung cung khai niem: mot dict
 * VI + EN, key don gian, doi ngon ngu ngay ma khong can reload.
 *
 * Cach dung:
 *   const t = useT();
 *   <Kpi label={t("overview.liveNow")} ... />
 *
 * Migration la dan gian: cac chuoi con lai duoc doi tu tung route sang
 * t("key"); truoc khi doi het, giu chuoi goc trong dict duoi cung key.
 */
import { useSyncExternalStore } from "react";

export type Lang = "vi" | "en";

const STORAGE_KEY = "streamkeeper.lang";

const listeners = new Set<() => void>();
let cached: Lang | null = null;
let hydrated = false;

function read(): Lang {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "vi" || raw === "en") return raw;
  } catch {
    /* private mode */
  }
  return "vi"; // ngon ngu mac dinh cua nguoi dung chinh
}

export function getLang(): Lang {
  if (typeof window === "undefined") return "vi";
  if (!hydrated) {
    cached = read();
    hydrated = true;
  }
  return cached as Lang;
}

export function setLang(lang: Lang) {
  cached = lang;
  hydrated = true;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* keep in-memory */
  }
  listeners.forEach((l) => l());
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang, () => "vi");
}

export function useT(): (key: I18nKey) => string {
  const lang = useLang();
  return (key) => dict[lang][key] ?? dict.vi[key] ?? key;
}

/** Tim chuoi da co san o lang khac de migrate nhanh: t("key") hoac co dinh. */
export type I18nKey = keyof typeof dict.vi;

const dict = {
  vi: {
    "app.overview": "Tổng quan",
    "app.targets": "Targets",
    "app.recordings": "Bản ghi",
    "app.discovery": "Khám phá",
    "app.webhooks": "Webhooks",
    "app.settings": "Cài đặt",
    "overview.subtitle": "Tín hiệu live, phiên đang ghi và nhịp lưu trữ trong một màn hình.",
    "overview.addTarget": "Thêm target",
    "overview.liveNow": "Live bây giờ",
    "overview.liveNow.note": "trên {n} targets",
    "overview.recording": "Đang ghi",
    "overview.recording.note": "sessions đang ghi",
    "overview.archive": "Lưu trữ (trang này)",
    "overview.pausedTargets": "Targets tạm dừng",
    "overview.pausedTargets.note": "status = paused",
    "overview.trend.title": "Nhịp lưu trữ theo ngày",
    "overview.trend.byTarget": "Dung lượng theo target ({n} bản ghi gần nhất)",
    "overview.broadcastingNow": "Đang phát sóng",
    "overview.activeSessions": "Sessions đang hoạt động",
    "overview.eventStream": "Event stream",
    "overview.latestRecordings": "Bản ghi mới nhất",
    "overview.empty.live": "Không có tín hiệu live lúc này.",
    "overview.empty.sessions": "Không có phiên nào đang chạy.",
    "overview.empty.events": "Chưa có sự kiện nào.",
    "overview.empty.recordings": "Chưa có bản ghi nào.",
    "overview.noSession": "chưa có session",
    "common.loading": "Đang tải…",
    "common.error": "Không tải được dữ liệu",
    "common.retry": "Thử lại",
  },
  en: {
    "app.overview": "Overview",
    "app.targets": "Targets",
    "app.recordings": "Recordings",
    "app.discovery": "Discovery",
    "app.webhooks": "Webhooks",
    "app.settings": "Settings",
    "overview.subtitle": "Live signal, active recordings, and archive throughput at a glance.",
    "overview.addTarget": "Add target",
    "overview.liveNow": "Live now",
    "overview.liveNow.note": "of {n} targets",
    "overview.recording": "Recording",
    "overview.recording.note": "sessions recording",
    "overview.archive": "Archive (this page)",
    "overview.pausedTargets": "Paused targets",
    "overview.pausedTargets.note": "status = paused",
    "overview.trend.title": "Archive throughput by day",
    "overview.trend.byTarget": "Storage by target ({n} recent recordings)",
    "overview.broadcastingNow": "Broadcasting now",
    "overview.activeSessions": "Active sessions",
    "overview.eventStream": "Event stream",
    "overview.latestRecordings": "Latest recordings",
    "overview.empty.live": "No live signal right now.",
    "overview.empty.sessions": "No active sessions.",
    "overview.empty.events": "No events yet.",
    "overview.empty.recordings": "No recordings yet.",
    "overview.noSession": "no session yet",
    "common.loading": "Loading…",
    "common.error": "Failed to load data",
    "common.retry": "Retry",
  },
} as const;
