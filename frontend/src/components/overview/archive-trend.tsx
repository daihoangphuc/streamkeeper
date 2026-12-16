/* eslint-disable react-refresh/only-export-components */
import { memo, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { fmtBytes, fmtDuration } from "@/lib/format";
import { CHART_CLASSES } from "@/lib/chart-theme";
import { useT, type Lang } from "@/lib/i18n";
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
        <span className="h-2.5 w-2.5 rounded-sm bg-gradient-to-t from-chart-1/40 to-chart-1" />
        storage
      </span>
      <span className="flex items-center gap-1.5">
        <span className="h-1.5 w-1.5 rounded-full bg-chart-2" />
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

export const ArchiveTrend = memo(function ArchiveTrend({
  days: rawDays,
  onSelectRange,
}: {
  days: ArchiveDayOut[];
  onSelectRange?: (range: { from: string; to: string }) => void;
}) {
  const tr = useT();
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

  function openDayTooltip(el: HTMLElement, day: DayBucket) {
    const rect = el.getBoundingClientRect();
    const rawX = rect.left + rect.width / 2;
    const maxW = typeof window !== "undefined" ? Math.max(96, window.innerWidth - 96) : rawX;
    setTooltip({
      day,
      x: Math.max(96, Math.min(maxW, rawX)),
      y: Math.max(100, rect.top),
    });
  }

  function handleDayActivate(el: HTMLButtonElement, day: DayBucket) {
    if (onSelectRange) {
      setTooltip(null);
      onSelectRange({ from: day.key, to: day.key });
      return;
    }
    if (hoveredDay?.key === day.key) {
      setTooltip(null);
    } else {
      openDayTooltip(el, day);
    }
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
  const windowFrom = days[0]?.key;
  const windowTo = days[days.length - 1]?.key;
  const openFullWindow =
    onSelectRange && windowFrom && windowTo
      ? () => onSelectRange({ from: windowFrom, to: windowTo })
      : undefined;
  const openActiveDay =
    onSelectRange && activeInfo
      ? () => onSelectRange({ from: activeInfo.key, to: activeInfo.key })
      : undefined;
  const windowAria = tr("overview.trend.openWindowAria", { days: days.length });

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <TrendStat
          label={`Total storage (${days.length}d)`}
          value={fmtBytes(totalBytes)}
          onClick={openFullWindow}
          ariaLabel={openFullWindow ? `${windowAria} (${fmtBytes(totalBytes)})` : undefined}
        />
        <TrendStat
          label="Recordings"
          value={`${totalCount}`}
          note={`${activeDays}/${days.length} active days`}
          onClick={openFullWindow}
          ariaLabel={openFullWindow ? `${windowAria} (${totalCount})` : undefined}
        />
        <TrendStat
          label="Total duration"
          value={fmtDuration(totalDuration)}
          onClick={openFullWindow}
          ariaLabel={openFullWindow ? `${windowAria} (${fmtDuration(totalDuration)})` : undefined}
        />
        <TrendStat
          label={hoveredDay ? "Selected" : "Peak day"}
          value={activeInfo.label}
          note={
            activeInfo.bytes > 0
              ? `${fmtBytes(activeInfo.bytes)} · ${activeInfo.count} recs`
              : "0 B · 0 recs"
          }
          onClick={openActiveDay}
          ariaLabel={
            openActiveDay
              ? tr("overview.trend.openDayAria", {
                  date: activeInfo.dateStr,
                  size: fmtBytes(activeInfo.bytes),
                  count: activeInfo.count,
                })
              : undefined
          }
        />
      </div>

      <div className="relative pl-14">
        {/* Storage axis labels */}
        <div className="absolute left-0 top-0 flex h-44 w-12 flex-col justify-between text-right font-mono text-[10px] tabular-nums text-muted-foreground">
          <span>{fmtBytes(maxBytes)}</span>
          <span>{fmtBytes(maxBytes / 2)}</span>
          <span>0</span>
        </div>

        <div className="relative isolate">
          {/* Chart overlay layers aligned to the 176px (h-44) bar area */}
          <div className="pointer-events-none absolute inset-x-0 top-0 h-44">
            {/* Horizontal gridlines */}
            <div className="absolute inset-0 flex flex-col justify-between">
              <span className={`w-full ${CHART_CLASSES.gridLine}`} />
              <span className={`w-full ${CHART_CLASSES.gridLine}`} />
              <span className={`w-full ${CHART_CLASSES.gridLine}`} />
            </div>

            {/* Recording count line (secondary axis) */}
            <svg
              className="absolute inset-0 z-[2] h-full w-full"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <path
                d={linePath}
                fill="none"
                stroke="currentColor"
                strokeWidth={1.2}
                className={CHART_CLASSES.secondaryStroke}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            <div className="absolute inset-0 z-[2]">
              {points.map((p) => (
                <span
                  key={p.day.key}
                  className={`absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full border transition-transform ${CHART_CLASSES.secondaryDot} ${
                    hoveredDay?.key === p.day.key ? "scale-150 ring-2 ring-chart-2/50" : ""
                  }`}
                  style={{ left: `${p.x}%`, top: `${p.y}%` }}
                />
              ))}
            </div>
          </div>

          {/* Unified clickable day columns (bar + date label share one accessible button) */}
          <div className="relative flex gap-1.5">
            {days.map((d, i) => {
              const pct = d.bytes > 0 ? Math.max(3, (d.bytes / maxBytes) * 100) : 0;
              const isHovered = hoveredDay?.key === d.key;
              return (
                <button
                  key={d.key}
                  type="button"
                  aria-label={tr("overview.trend.openDayAria", {
                    date: d.dateStr,
                    size: fmtBytes(d.bytes),
                    count: d.count,
                  })}
                  className="group relative flex min-w-0 flex-1 cursor-pointer flex-col items-stretch rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onMouseEnter={(e) => openDayTooltip(e.currentTarget, d)}
                  onMouseLeave={() => setTooltip(null)}
                  onFocus={(e) => openDayTooltip(e.currentTarget, d)}
                  onBlur={() => setTooltip(null)}
                  onClick={(e) => handleDayActivate(e.currentTarget, d)}
                >
                  <span className="flex h-44 w-full items-end transition-transform group-active:scale-y-[0.98]">
                    {d.bytes > 0 ? (
                      <span
                        className={`block w-full rounded-t-md transition-[opacity,box-shadow] duration-150 ${CHART_CLASSES.primaryBar} ${
                          isHovered
                            ? "opacity-100 ring-2 ring-chart-1/60"
                            : "opacity-85 group-hover:opacity-100"
                        }`}
                        style={{ height: `${pct}%` }}
                      />
                    ) : (
                      <span
                        className={`block h-1 w-full rounded-sm bg-border/60 transition-colors ${
                          isHovered ? "bg-chart-1/40 ring-1 ring-chart-1" : "group-hover:bg-border"
                        }`}
                      />
                    )}
                  </span>
                  <span
                    className={`mt-2 block w-full text-center font-mono text-[10px] leading-tight tabular-nums transition-colors group-hover:text-primary ${
                      isHovered ? "font-bold text-primary" : "text-muted-foreground"
                    }`}
                  >
                    <span className={i % 2 === 0 ? "" : "hidden sm:inline"}>{d.label}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] tabular-nums text-muted-foreground">
        <p>{`Calculated from ${totalCount} recordings across ${days.length} days · peak ${maxCount}/day`}</p>
        {onSelectRange ? (
          <span className="text-primary/85">{tr("overview.trend.footerHint")}</span>
        ) : null}
      </div>

      {/* Floating tooltip — rendered via React Portal into document.body so it never affects parent layout or height */}
      {typeof document !== "undefined" &&
        tooltip &&
        createPortal(
          <div
            role="tooltip"
            className="pointer-events-none fixed z-[9999] -translate-x-1/2 -translate-y-full"
            style={{ left: tooltip.x, top: tooltip.y - 8 }}
          >
            <div className={`${CHART_CLASSES.tooltipSurface} font-mono tabular-nums`}>
              <div className="mb-1 font-semibold text-foreground">{tooltip.day.dateStr}</div>
              <div className="space-y-0.5 text-muted-foreground">
                <div>
                  Storage: <strong className="text-primary">{fmtBytes(tooltip.day.bytes)}</strong>
                </div>
                <div>
                  Recordings: <strong className="text-chart-2">{tooltip.day.count}</strong>
                </div>
                <div>
                  Duration:{" "}
                  <strong className="text-foreground">{fmtDuration(tooltip.day.duration)}</strong>
                </div>
              </div>
              {onSelectRange ? (
                <div className="mt-1.5 border-t border-border-subtle pt-1 text-[10px] font-medium text-primary">
                  {tr("overview.trend.clickHint")}
                </div>
              ) : null}
            </div>
            {/* Tooltip arrow */}
            <div className="mx-auto h-2 w-2 -translate-y-px rotate-45 border-b border-r border-border-hover bg-popover" />
          </div>,
          document.body,
        )}
    </div>
  );
});
