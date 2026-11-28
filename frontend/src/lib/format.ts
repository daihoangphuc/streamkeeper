import { formatDistanceToNowStrict } from "date-fns";
import { enUS } from "date-fns/locale/en-US";
import { vi } from "date-fns/locale/vi";
import { getLang } from "@/lib/i18n";

export function fmtBytes(n: number | null | undefined): string {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 && i > 0 ? 2 : 1)} ${units[i]}`;
}

export function fmtDuration(sec: number | null | undefined): string {
  if (!sec) return "0s";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

export function fmtNumber(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function fmtAgo(iso: string): string {
  try {
    // Khoang thoi gian phai theo dung ngon ngu dang chon: truoc day luon dung
    // locale mac dinh (English) nen UI tieng Viet hien "5 minutes ago".
    return formatDistanceToNowStrict(new Date(iso), {
      addSuffix: true,
      locale: getLang() === "vi" ? vi : enUS,
    });
  } catch {
    return iso;
  }
}

export function fmtTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function fmtUptime(seconds?: number | null, isVi = false): string {
  if (!seconds || seconds <= 0) return "N/A";
  const weeks = Math.floor(seconds / (86400 * 7));
  const remDays = Math.floor((seconds % (86400 * 7)) / 86400);
  const days = Math.floor(seconds / 86400);
  const hrs = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (weeks > 0)
    return isVi ? `${weeks} tuần ${remDays} ngày ${hrs} giờ` : `${weeks}w ${remDays}d ${hrs}h`;
  if (days > 0) return isVi ? `${days} ngày ${hrs} giờ ${mins} phút` : `${days}d ${hrs}h ${mins}m`;
  if (hrs > 0) return isVi ? `${hrs} giờ ${mins} phút` : `${hrs}h ${mins}m`;
  return isVi ? `${minutesOrZero(mins)} phút` : `${mins}m`;
}

function minutesOrZero(m: number): number {
  return Number.isFinite(m) ? m : 0;
}
