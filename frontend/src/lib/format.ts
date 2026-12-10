import { getLang } from "@/lib/i18n";
import { getIntlLocale } from "@/lib/i18n-config";

const timeFormatters = new Map<string, Intl.DateTimeFormat>();
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const numberFormatters = new Map<string, Intl.NumberFormat>();
const compactNumberFormatters = new Map<string, Intl.NumberFormat>();
const relativeTimeFormatters = new Map<string, Intl.RelativeTimeFormat>();

function getTimeFormatter(locale: string): Intl.DateTimeFormat {
  let fmt = timeFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    timeFormatters.set(locale, fmt);
  }
  return fmt;
}

function getDateFormatter(locale: string): Intl.DateTimeFormat {
  let fmt = dateFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale);
    dateFormatters.set(locale, fmt);
  }
  return fmt;
}

function getNumberFormatter(locale: string): Intl.NumberFormat {
  let fmt = numberFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale);
    numberFormatters.set(locale, fmt);
  }
  return fmt;
}

function getCompactFormatter(locale: string): Intl.NumberFormat {
  let fmt = compactNumberFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, {
      notation: "compact",
      maximumFractionDigits: 1,
    });
    compactNumberFormatters.set(locale, fmt);
  }
  return fmt;
}

function getRelativeTimeFormatter(locale: string): Intl.RelativeTimeFormat {
  let fmt = relativeTimeFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    relativeTimeFormatters.set(locale, fmt);
  }
  return fmt;
}

export function fmtBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return "0\u00A0B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 && i > 0 ? 2 : 1)}\u00A0${units[i]}`;
}

export function fmtDuration(sec: number | null | undefined): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return "0s";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

export function fmtNumber(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const locale = getIntlLocale(getLang());
  if (Math.abs(n) >= 1_000) {
    return getCompactFormatter(locale).format(n);
  }
  return getNumberFormatter(locale).format(n);
}

const RELATIVE_TIME_DIVISIONS: ReadonlyArray<{
  readonly maxSec: number;
  readonly unit: Intl.RelativeTimeFormatUnit;
  readonly divisor: number;
}> = [
  { maxSec: 60, unit: "second", divisor: 1 },
  { maxSec: 3600, unit: "minute", divisor: 60 },
  { maxSec: 86400, unit: "hour", divisor: 3600 },
  { maxSec: 86400 * 7, unit: "day", divisor: 86400 },
  { maxSec: 86400 * 30, unit: "week", divisor: 86400 * 7 },
  { maxSec: 86400 * 365, unit: "month", divisor: 86400 * 30 },
  { maxSec: Infinity, unit: "year", divisor: 86400 * 365 },
];

export function fmtAgo(iso: string): string {
  try {
    const d = new Date(iso);
    const ms = d.getTime();
    if (Number.isNaN(ms)) return iso;
    const diffSec = Math.round((ms - Date.now()) / 1000);
    const absSec = Math.abs(diffSec);
    const locale = getIntlLocale(getLang());
    const rtf = getRelativeTimeFormatter(locale);
    if (absSec < 5) {
      return rtf.format(0, "second");
    }
    for (const div of RELATIVE_TIME_DIVISIONS) {
      if (absSec < div.maxSec) {
        const value = Math.round(diffSec / div.divisor);
        return rtf.format(value, div.unit);
      }
    }
    return iso;
  } catch {
    return iso;
  }
}

export function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const locale = getIntlLocale(getLang());
  return getTimeFormatter(locale).format(d);
}

export function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const locale = getIntlLocale(getLang());
  return getDateFormatter(locale).format(d);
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
