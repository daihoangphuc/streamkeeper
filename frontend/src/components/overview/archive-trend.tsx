/* eslint-disable react-refresh/only-export-components */
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { fmtBytes, fmtDuration } from "@/lib/format";
import type { Lang } from "@/lib/i18n";
import type { ArchiveDayOut } from "@/lib/api-types";
import { TrendStat } from "./kpi";

/** Archive chart window (days). */
export const TREND_DAYS = 14;

export type DayBucket = ArchiveDayOut & {
  label: string;
  weekday: string;
  dateStr: string;
};

/**
 * The backend already aggregates by viewer local day (/api/v1/overview/storage).
 * The frontend only attaches display labels — no client-side slicing or totaling.
 */
export function buildDayBuckets(raw: ArchiveDayOut[]): DayBucket[] {
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return raw.map((day) => {
    const [y, m, d] = day.key.split("-").map(Number);
    const date = new Date(y, m - 1, d);
    const weekday = weekdays[date.getDay()];
    return {
      ...day,
      label: `${date.getDate()}/${date.getMonth() + 1}`,
      weekday,
      dateStr: `${weekday}, ${date.getDate()}/${date.getMonth() + 1}/${date.getFullYear()}`,
    };
  });
}

export function TrendLegend(props: { lang?: Lang }) {
  void props;
  return (
    <div className="flex items-center gap-3 data-label">
      <span className="flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm bg-gradient-to-t from-primary-fill/40 to-primary-fill" />
        storage
      </span>
      <span className="flex items-center gap-1.5">
        <span className="h-1.5 w-1.5 rounded-full bg-signal" />
        recordings
      </span>
    </div>
  );
}

type TooltipState = {
  day: DayBucket;
  x: number;
  y: number;
} | null;

export function ArchiveTrend({ days: rawDays }: { days: ArchiveDayOut[] }) {
  const [tooltip, setTooltip] = useState<TooltipState>(null);

  // Overview re-renders on every SSE frame. All chart derivations are pure and
  // depend only on the (cache-stable) backend buckets, so compute them once.
  const {
    days,
    maxBytes,
    maxCount,
    totalBytes,
    totalCount,
    totalDuration,
    activeDays,
    busiest,
    points,
    linePath,
  } = useMemo(() => {
    const days = buildDayBuckets(rawDays);
    const maxBytes = Math.max(1, ...days.map((d) => d.bytes));
    const maxCount = Math.max(1, ...days.map((d) => d.count));
    const totalBytes = days.reduce((sum, d) => sum + d.bytes, 0);
    const totalCount = days.reduce((sum, d) => sum + d.count, 0);
    const totalDuration = days.reduce((sum, d) => sum + d.duration, 0);
    const activeDays = days.filter((d) => d.count > 0).length;
    const busiest = days.reduce((best, d) => (d.bytes > best.bytes ? d : best), days[0]);
    // Polyline coordinates for recording count in a 100x100 viewBox,
    // overlaid on the bar grid via preserveAspectRatio="none".
    const points = days.map((d, i) => {
      const x = days.length === 1 ? 50 : (i / (days.length - 1)) * 100;
      const y = 100 - (d.count / maxCount) * 100;
      return { x, y, day: d };
    });
    const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ");
    return {
      days,
      maxBytes,
      maxCount,
      totalBytes,
      totalCount,
      totalDuration,
      activeDays,
      busiest,
      points,
      linePath,
    };
  }, [rawDays]);

  function openDayTooltip(el: HTMLButtonElement, day: DayBucket) {
    const rect = el.getBoundingClientRect();
    const rawX = rect.left + rect.width / 2;
    const maxW = typeof window !== "undefined" ? Math.max(96, window.innerWidth - 96) : rawX;
    setTooltip({
      day,
      x: Math.max(96, Math.min(maxW, rawX)),
      y: Math.max(100, rect.top),
    });
  }

  if (totalCount === 0) {
    return (
      <div className="py-12 text-center text-xs text-muted-foreground">
        {`No recordings in the last ${TREND_DAYS} days.`}
      </div>
    );
  }

  const hoveredDay = tooltip?.day ?? null;
  const activeInfo = hoveredDay ?? busiest;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <TrendStat label="Total storage (14d)" value={fmtBytes(totalBytes)} />
        <TrendStat
          label="Recordings"
          value={`${totalCount}`}
          note={`${activeDays}/${TREND_DAYS} active days`}
        />
        <TrendStat label="Total duration" value={fmtDuration(totalDuration)} />
        <TrendStat
          label={hoveredDay ? "Selected" : "Peak day"}
          value={activeInfo.label}
          note={
            activeInfo.bytes > 0
              ? `${fmtBytes(activeInfo.bytes)} · ${activeInfo.count} recs`
              : "0 B · 0 recs"
          }
        />
      </div>

      <div className="relative pl-12 sm:pl-14">
        {/* Storage axis labels */}
        <div className="absolute left-0 top-0 flex h-44 w-12 flex-col justify-between text-right font-mono text-[10px] tabular-nums text-muted-foreground">
          <span>{fmtBytes(maxBytes)}</span>
          <span>{fmtBytes(maxBytes / 2)}</span>
          <span>0</span>
        </div>

        <div className="relative h-44">
          {/* Horizontal gridlines */}
          <div className="pointer-events-none absolute inset-0 flex flex-col justify-between">
            <span className="h-px w-full bg-border/70" />
            <span className="h-px w-full bg-border/40" />
            <span className="h-px w-full bg-border/70" />
          </div>

          {/* Storage bars */}
          <div className="absolute inset-0 flex items-end gap-1.5">
            {days.map((d) => {
              const pct = d.bytes > 0 ? Math.max(3, (d.bytes / maxBytes) * 100) : 0;
              const isHovered = hoveredDay?.key === d.key;
              return (
                <button
                  key={d.key}
                  type="button"
                  aria-label={`${d.dateStr}: ${fmtBytes(d.bytes)}, ${d.count} recordings`}
                  className="group relative flex h-full min-w-0 flex-1 cursor-pointer items-end rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onMouseEnter={(e) => openDayTooltip(e.currentTarget, d)}
                  onMouseLeave={() => setTooltip(null)}
                  onFocus={(e) => openDayTooltip(e.currentTarget, d)}
                  onBlur={() => setTooltip(null)}
                  onClick={(e) => {
                    if (hoveredDay?.key === d.key) {
                      setTooltip(null);
                    } else {
                      openDayTooltip(e.currentTarget, d);
                    }
                  }}
                >
                  {d.bytes > 0 ? (
                    <div
                      className={`w-full rounded-t-sm bg-gradient-to-t from-primary-fill/35 via-primary-fill/75 to-primary-fill transition-opacity ${
                        isHovered
                          ? "opacity-100 ring-2 ring-primary"
                          : "opacity-85 group-hover:opacity-100"
                      }`}
                      style={{ height: `${pct}%` }}
                    />
                  ) : (
                    <div
                      className={`h-1 w-full rounded-sm bg-border/60 transition-colors ${
                        isHovered ? "bg-primary/40 ring-1 ring-primary" : "group-hover:bg-border"
                      }`}
                    />
                  )}
                </button>
              );
            })}
          </div>

          {/* Recording count line (secondary axis) */}
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path
              d={linePath}
              fill="none"
              stroke="currentColor"
              strokeWidth={0.8}
              className="text-signal"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          <div className="pointer-events-none absolute inset-0">
            {points.map((p) => (
              <span
                key={p.day.key}
                className={`absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-surface bg-signal transition-transform ${
                  hoveredDay?.key === p.day.key ? "scale-150 ring-2 ring-signal/50" : ""
                }`}
                style={{ left: `${p.x}%`, top: `${p.y}%` }}
              />
            ))}
          </div>
        </div>

        {/* Day labels */}
        <div className="mt-2 flex gap-1.5">
          {days.map((d, i) => (
            <div
              key={d.key}
              className={`min-w-0 flex-1 text-center font-mono text-[10px] leading-tight tabular-nums transition-colors ${
                hoveredDay?.key === d.key ? "font-bold text-primary" : "text-muted-foreground"
              }`}
            >
              <div className={i % 2 === 0 ? "" : "hidden sm:block"}>{d.label}</div>
            </div>
          ))}
        </div>
      </div>

      <p className="font-mono text-[10px] tabular-nums text-muted-foreground">
        {`Calculated from ${totalCount} recordings across ${TREND_DAYS} days · peak ${maxCount}/day`}
      </p>

      {/* Floating tooltip — rendered via React Portal into document.body so it never affects parent layout or height */}
      {typeof document !== "undefined" &&
        tooltip &&
        createPortal(
          <div
            role="tooltip"
            className="pointer-events-none fixed z-[9999] -translate-x-1/2 -translate-y-full"
            style={{ left: tooltip.x, top: tooltip.y - 8 }}
          >
            <div className="rounded-md border border-primary/30 bg-popover px-3 py-2 font-mono text-xs tabular-nums shadow-(--shadow-popover) ring-1 ring-border">
              <div className="mb-1 font-semibold text-foreground">{tooltip.day.dateStr}</div>
              <div className="space-y-0.5 text-muted-foreground">
                <div>
                  Storage: <strong className="text-primary">{fmtBytes(tooltip.day.bytes)}</strong>
                </div>
                <div>
                  Recordings: <strong className="text-signal">{tooltip.day.count}</strong>
                </div>
                <div>
                  Duration:{" "}
                  <strong className="text-foreground">{fmtDuration(tooltip.day.duration)}</strong>
                </div>
              </div>
            </div>
            {/* Tooltip arrow */}
            <div className="mx-auto h-2 w-2 -translate-y-px rotate-45 border-b border-r border-primary/30 bg-popover" />
          </div>,
          document.body,
        )}
    </div>
  );
}
