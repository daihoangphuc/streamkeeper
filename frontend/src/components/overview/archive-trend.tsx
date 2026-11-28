/* eslint-disable react-refresh/only-export-components */
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { fmtBytes, fmtDuration } from "@/lib/format";
import type { ArchiveDayOut } from "@/lib/api-types";
import { TrendStat } from "./kpi";

/** Cửa sổ biểu đồ lưu trữ (ngày). */
export const TREND_DAYS = 14;

export type DayBucket = ArchiveDayOut & {
  label: string;
  weekday: string;
  dateStr: string;
};

/**
 * Backend đã gom theo ngày local của viewer (/api/v1/overview/storage).
 * FE chỉ thêm nhãn hiển thị — không tự cắt trang hay tự tính tổng nữa.
 */
export function buildDayBuckets(raw: ArchiveDayOut[]): DayBucket[] {
  const weekdays = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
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

export function TrendLegend() {
  return (
    <div className="flex items-center gap-3 data-label">
      <span className="flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm bg-gradient-to-t from-primary/40 to-primary" />
        dung lượng
      </span>
      <span className="flex items-center gap-1.5">
        <span className="h-1.5 w-1.5 rounded-full bg-signal" />
        số bản ghi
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
    // Toạ độ đường gấp khúc "số bản ghi" trong hệ 100x100 (viewBox), rồi đặt
    // overlay trên khung cột bằng preserveAspectRatio="none".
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

  if (totalCount === 0) {
    return (
      <div className="py-12 text-center text-xs text-muted-foreground">
        Chưa có bản ghi nào trong {TREND_DAYS} ngày gần đây.
      </div>
    );
  }

  const hoveredDay = tooltip?.day ?? null;
  const activeInfo = hoveredDay ?? busiest;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <TrendStat label="Tổng dung lượng (14 ngày)" value={fmtBytes(totalBytes)} />
        <TrendStat
          label="Bản ghi"
          value={`${totalCount}`}
          note={`${activeDays}/${TREND_DAYS} ngày có hoạt động`}
        />
        <TrendStat label="Tổng thời lượng" value={fmtDuration(totalDuration)} />
        <TrendStat
          label={hoveredDay ? "Đang chọn" : "Ngày cao nhất"}
          value={activeInfo.label}
          note={
            activeInfo.bytes > 0
              ? `${fmtBytes(activeInfo.bytes)} · ${activeInfo.count} bản ghi`
              : "0 B · 0 bản ghi"
          }
        />
      </div>

      <div className="relative pl-12 sm:pl-14">
        {/* Nhãn trục dung lượng */}
        <div className="absolute left-0 top-0 flex h-44 w-12 flex-col justify-between text-right font-mono text-[10px] text-muted-foreground">
          <span>{fmtBytes(maxBytes)}</span>
          <span>{fmtBytes(maxBytes / 2)}</span>
          <span>0</span>
        </div>

        <div className="relative h-44">
          {/* Lưới ngang */}
          <div className="pointer-events-none absolute inset-0 flex flex-col justify-between">
            <span className="h-px w-full bg-border/70" />
            <span className="h-px w-full bg-border/40" />
            <span className="h-px w-full bg-border/70" />
          </div>

          {/* Cột dung lượng */}
          <div className="absolute inset-0 flex items-end gap-1.5">
            {days.map((d) => {
              const pct = d.bytes > 0 ? Math.max(3, (d.bytes / maxBytes) * 100) : 0;
              const isHovered = hoveredDay?.key === d.key;
              return (
                <div
                  key={d.key}
                  className="group relative flex h-full min-w-0 flex-1 cursor-pointer items-end"
                  onMouseEnter={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    setTooltip({
                      day: d,
                      x: rect.left + rect.width / 2,
                      y: rect.top,
                    });
                  }}
                  onMouseMove={(e) => {
                    setTooltip((prev) => (prev ? { ...prev, x: e.clientX, y: e.clientY } : prev));
                  }}
                  onMouseLeave={() => setTooltip(null)}
                >
                  {d.bytes > 0 ? (
                    <div
                      className={`w-full rounded-t-sm bg-gradient-to-t from-primary/30 via-primary/70 to-primary transition-opacity ${
                        isHovered
                          ? "opacity-100 ring-2 ring-primary"
                          : "opacity-80 group-hover:opacity-100"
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
                </div>
              );
            })}
          </div>

          {/* Đường số bản ghi (trục phụ) */}
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-hidden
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

        {/* Nhãn ngày */}
        <div className="mt-2 flex gap-1.5">
          {days.map((d, i) => (
            <div
              key={d.key}
              className={`min-w-0 flex-1 text-center font-mono text-[9px] leading-tight transition-colors ${
                hoveredDay?.key === d.key ? "font-bold text-primary" : "text-muted-foreground"
              }`}
            >
              <div className={i % 2 === 0 ? "" : "hidden sm:block"}>{d.label}</div>
            </div>
          ))}
        </div>
      </div>

      <p className="font-mono text-[10px] text-muted-foreground">
        Tính từ {totalCount} bản ghi trong {TREND_DAYS} ngày · trục phụ tối đa {maxCount} bản
        ghi/ngày
      </p>

      {/* Floating tooltip — render via React Portal vào document.body để tuyệt đối không ảnh hưởng layout / height của component cha */}
      {typeof document !== "undefined" &&
        tooltip &&
        createPortal(
          <div
            className="pointer-events-none fixed z-[9999] -translate-x-1/2 -translate-y-full"
            style={{ left: tooltip.x, top: tooltip.y - 8 }}
          >
            <div className="rounded-md border border-primary/30 bg-popover px-3 py-2 font-mono text-xs shadow-xl ring-1 ring-border">
              <div className="mb-1 font-semibold text-foreground">{tooltip.day.dateStr}</div>
              <div className="space-y-0.5 text-muted-foreground">
                <div>
                  Dung lượng:{" "}
                  <strong className="text-primary">{fmtBytes(tooltip.day.bytes)}</strong>
                </div>
                <div>
                  Bản ghi: <strong className="text-signal">{tooltip.day.count}</strong>
                </div>
                <div>
                  Thời lượng:{" "}
                  <strong className="text-foreground">{fmtDuration(tooltip.day.duration)}</strong>
                </div>
              </div>
            </div>
            {/* Mũi tên tooltip */}
            <div className="mx-auto h-2 w-2 -translate-y-px rotate-45 border-b border-r border-primary/30 bg-popover" />
          </div>,
          document.body,
        )}
    </div>
  );
}
