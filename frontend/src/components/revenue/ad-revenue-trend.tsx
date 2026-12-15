import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { TrendStat } from "@/components/overview/kpi";
import { CHART_CLASSES } from "@/lib/chart-theme";
import type { AdRevenueDayItem } from "@/lib/repositories/ad-revenue";

function fmtUsd(value: number, minDecimals = 2, maxDecimals = 2): string {
  const safe = Number.isFinite(value) ? value : 0;
  return `$${safe.toLocaleString("en-US", {
    minimumFractionDigits: minDecimals,
    maximumFractionDigits: maxDecimals,
  })}`;
}

function fmtUsdPrecise(value: number): string {
  if (value > 0 && value < 0.01) return fmtUsd(value, 4, 4);
  return fmtUsd(value, 2, 2);
}

function fmtShortDate(isoDate: string): { short: string; full: string } {
  const parts = isoDate.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return { short: isoDate, full: isoDate };
  }
  const [y, m, d] = parts;
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const wd = weekdays[date.getUTCDay()] ?? "";
  return {
    short: `${d}/${m}`,
    full: `${wd}, ${isoDate}`,
  };
}

type TooltipState = {
  day: AdRevenueDayItem & { short: string; full: string };
  x: number;
  y: number;
} | null;

export function AdRevenueTrend({
  days: rawDays,
  summary,
}: {
  days: AdRevenueDayItem[];
  summary: {
    todayRevenue: number;
    todayImpressions: number;
    dailyAvgRevenue: number;
    estimatedMonthlyRevenue: number;
    bestDay: AdRevenueDayItem | null;
  };
}) {
  const [tooltip, setTooltip] = useState<TooltipState>(null);

  useEffect(() => {
    if (!tooltip) return;
    const dismiss = () => setTooltip(null);
    window.addEventListener("scroll", dismiss, { passive: true, capture: true });
    window.addEventListener("resize", dismiss, { passive: true });
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [tooltip]);

  const { days, maxRevenue, totalImpressions, points, linePath } = useMemo(() => {
    const days = rawDays.map((d) => ({ ...d, ...fmtShortDate(d.date) }));
    const maxRevenue = Math.max(0.0001, ...days.map((d) => d.revenue));
    const maxImpressions = Math.max(1, ...days.map((d) => d.impressions));
    const totalImpressions = days.reduce((acc, d) => acc + d.impressions, 0);
    const points = days.map((d, i) => {
      const x = days.length <= 1 ? 50 : (i / (days.length - 1)) * 100;
      const y = 100 - (d.impressions / maxImpressions) * 100;
      return { x, y, day: d };
    });
    const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ");
    return { days, maxRevenue, totalImpressions, points, linePath };
  }, [rawDays]);

  function openTooltip(
    el: HTMLButtonElement,
    day: AdRevenueDayItem & { short: string; full: string },
  ) {
    const rect = el.getBoundingClientRect();
    const rawX = rect.left + rect.width / 2;
    const maxW = typeof window !== "undefined" ? Math.max(110, window.innerWidth - 110) : rawX;
    setTooltip({
      day,
      x: Math.max(110, Math.min(maxW, rawX)),
      y: Math.max(112, rect.top),
    });
  }

  const labelStep = days.length <= 14 ? 1 : days.length <= 31 ? 4 : 10;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <TrendStat
          label="Today"
          value={fmtUsdPrecise(summary.todayRevenue)}
          note={`${summary.todayImpressions.toLocaleString("en-US")} impr`}
        />
        <TrendStat
          label="Daily Avg"
          value={fmtUsdPrecise(summary.dailyAvgRevenue)}
          note={`${days.length}-day window`}
        />
        <TrendStat
          label="Est. 30d Pace"
          value={`${fmtUsd(summary.estimatedMonthlyRevenue)}/mo`}
          note="Linear projection"
        />
        <TrendStat
          label="Best Day"
          value={summary.bestDay ? fmtUsdPrecise(summary.bestDay.revenue) : "$0.00"}
          note={
            summary.bestDay
              ? `${summary.bestDay.date} · ${summary.bestDay.impressions.toLocaleString("en-US")} impr`
              : "Awaiting traffic"
          }
        />
      </div>

      {totalImpressions === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-surface-2/30 px-4 py-10 text-center text-xs text-muted-foreground">
          No Adsterra impressions recorded yet in this date range. Adsterra updates Publisher API
          statistics every 15–60 minutes as real international visitors load pages.
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="relative h-44 w-full select-none pt-2">
            {/* Horizontal grid lines */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 inset-y-2 flex flex-col justify-between"
            >
              <div className={CHART_CLASSES.gridLine} />
              <div className={CHART_CLASSES.gridLine} />
              <div className={CHART_CLASSES.gridLine} />
              <div className="border-t border-border-subtle" />
            </div>

            {/* Impressions SVG trend overlay */}
            {points.length > 1 ? (
              <svg
                aria-hidden="true"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                className="pointer-events-none absolute inset-x-0 inset-y-2 h-[calc(100%-16px)] w-full overflow-visible"
              >
                <path
                  d={linePath}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.6}
                  vectorEffect="non-scaling-stroke"
                  className={CHART_CLASSES.secondaryStroke}
                />
              </svg>
            ) : null}

            {/* Interactive Revenue bars */}
            <div
              className="relative flex h-full items-end gap-0.5 sm:gap-1"
              onMouseLeave={() => setTooltip(null)}
            >
              {days.map((day) => {
                const heightPct =
                  day.revenue > 0
                    ? Math.max(6, Math.min(100, (day.revenue / maxRevenue) * 100))
                    : day.impressions > 0
                      ? 4
                      : 0;
                const active = tooltip?.day.date === day.date;
                return (
                  <button
                    key={day.date}
                    type="button"
                    aria-label={`${day.full}: ${fmtUsdPrecise(day.revenue)}, ${day.impressions.toLocaleString("en-US")} impressions`}
                    onMouseEnter={(e) => openTooltip(e.currentTarget, day)}
                    onFocus={(e) => openTooltip(e.currentTarget, day)}
                    onBlur={() => setTooltip(null)}
                    onClick={(e) => {
                      if (active) {
                        setTooltip(null);
                      } else {
                        openTooltip(e.currentTarget, day);
                      }
                    }}
                    className="group relative flex h-full min-w-0 flex-1 items-end rounded-t focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <span
                      style={{ height: `${heightPct}%` }}
                      className={`w-full rounded-t-md transition-opacity ${
                        active
                          ? CHART_CLASSES.primaryBarActive
                          : `${CHART_CLASSES.primaryBar} opacity-85 group-hover:opacity-100`
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-between font-mono text-[10px] tabular-nums text-muted-foreground">
            {days.map((day, idx) => {
              const show = idx === 0 || idx === days.length - 1 || idx % labelStep === 0;
              const hideOnNarrowMobile =
                show &&
                days.length > 7 &&
                days.length <= 14 &&
                idx !== 0 &&
                idx !== days.length - 1 &&
                idx % 2 === 1;
              return (
                <span
                  key={day.date}
                  className={
                    show
                      ? hideOnNarrowMobile
                        ? "hidden truncate sm:inline"
                        : "truncate"
                      : "hidden"
                  }
                >
                  {day.short}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {tooltip && typeof document !== "undefined"
        ? createPortal(
            <div
              role="tooltip"
              style={{
                left: `${tooltip.x}px`,
                top: `${tooltip.y - 10}px`,
                transform: "translate(-50%, -100%)",
              }}
              className={`pointer-events-none fixed z-50 w-52 ${CHART_CLASSES.tooltipSurface}`}
            >
              <div className="font-semibold text-foreground">{tooltip.day.full}</div>
              <div className="mt-1.5 space-y-1 font-mono text-[11px] tabular-nums">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Revenue</span>
                  <span className="font-semibold text-success">
                    {fmtUsdPrecise(tooltip.day.revenue)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Impressions</span>
                  <span>{tooltip.day.impressions.toLocaleString("en-US")}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Clicks / CTR</span>
                  <span>
                    {tooltip.day.clicks.toLocaleString("en-US")} ({tooltip.day.ctr.toFixed(2)}%)
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">eCPM</span>
                  <span>{fmtUsd(tooltip.day.cpm, 2, 3)}</span>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
