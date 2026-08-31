/* eslint-disable react-refresh/only-export-components */

import { fmtBytes, fmtDuration } from "@/lib/format";
import type { RecordingOut } from "@/lib/api-types";
import { TrendStat } from "./kpi";

/** Cua so bieu do nhieu luu tru (ngay). */
export const TREND_DAYS = 14;

export type DayBucket = {
  key: string;
  label: string;
  weekday: string;
  bytes: number;
  count: number;
  duration: number;
};

function dayKey(d: Date) {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function buildDailyBuckets(recordings: RecordingOut[], days: number): DayBucket[] {
  const weekdays = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
  const buckets = new Map<string, DayBucket>();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    buckets.set(dayKey(d), {
      key: dayKey(d),
      label: `${d.getDate()}/${d.getMonth() + 1}`,
      weekday: weekdays[d.getDay()],
      bytes: 0,
      count: 0,
      duration: 0,
    });
  }

  for (const r of recordings) {
    if (!r.created_at) continue;
    const at = new Date(r.created_at);
    if (Number.isNaN(at.getTime())) continue;
    at.setHours(0, 0, 0, 0);
    const bucket = buckets.get(dayKey(at));
    if (!bucket) continue; // bản ghi cũ hơn cửa sổ đang vẽ
    bucket.bytes += r.file_size_bytes ?? 0;
    bucket.count += 1;
    bucket.duration += r.duration_seconds ?? 0;
  }

  return [...buckets.values()];
}

export function TrendLegend() {
  return (
    <div className="flex items-center gap-3 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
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

export function ArchiveTrend({ recordings }: { recordings: RecordingOut[] }) {
  const days = buildDailyBuckets(recordings, TREND_DAYS);
  const maxBytes = Math.max(1, ...days.map((d) => d.bytes));
  const maxCount = Math.max(1, ...days.map((d) => d.count));
  const totalBytes = days.reduce((sum, d) => sum + d.bytes, 0);
  const totalCount = days.reduce((sum, d) => sum + d.count, 0);
  const totalDuration = days.reduce((sum, d) => sum + d.duration, 0);
  const activeDays = days.filter((d) => d.count > 0).length;
  const busiest = days.reduce((best, d) => (d.bytes > best.bytes ? d : best), days[0]);

  if (totalCount === 0) {
    return (
      <div className="py-12 text-center text-xs text-muted-foreground">
        Chưa có bản ghi nào trong {TREND_DAYS} ngày gần đây.
      </div>
    );
  }

  // Toạ độ đường gấp khúc "số bản ghi" trong hệ 100x100 (viewBox), rồi đặt
  // overlay trên khung cột bằng preserveAspectRatio="none".
  const points = days.map((d, i) => {
    const x = days.length === 1 ? 50 : (i / (days.length - 1)) * 100;
    const y = 100 - (d.count / maxCount) * 100;
    return { x, y, day: d };
  });
  const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ");

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <TrendStat label="Tổng dung lượng" value={fmtBytes(totalBytes)} />
        <TrendStat
          label="Bản ghi"
          value={`${totalCount}`}
          note={`${activeDays} ngày có hoạt động`}
        />
        <TrendStat label="Tổng thời lượng" value={fmtDuration(totalDuration)} />
        <TrendStat
          label="Ngày cao nhất"
          value={busiest.bytes > 0 ? busiest.label : "—"}
          note={busiest.bytes > 0 ? fmtBytes(busiest.bytes) : undefined}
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
              const pct = d.bytes > 0 ? Math.max(2, (d.bytes / maxBytes) * 100) : 0;
              return (
                <div
                  key={d.key}
                  className="group relative flex h-full min-w-0 flex-1 items-end"
                  title={`${d.weekday} ${d.label} — ${fmtBytes(d.bytes)} · ${d.count} bản ghi · ${fmtDuration(d.duration)}`}
                >
                  {d.bytes > 0 ? (
                    <div
                      className="w-full rounded-t bg-gradient-to-t from-primary/30 to-primary transition-opacity group-hover:opacity-80"
                      style={{ height: `${pct}%` }}
                    />
                  ) : (
                    <div className="h-px w-full bg-border" />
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
              strokeWidth={0.6}
              className="text-signal"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          <div className="pointer-events-none absolute inset-0">
            {points.map((p) => (
              <span
                key={p.day.key}
                className="absolute h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-signal"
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
              className="min-w-0 flex-1 text-center font-mono text-[9px] leading-tight text-muted-foreground"
            >
              {/* Nhãn lẽ ẩn bằng display:none (không phải opacity) để không chiếm
                  min-content — 14 nhãn × 22px vốn là nguyên nhân đẩy tràn panel. */}
              <div className={i % 2 === 0 ? "" : "hidden sm:block"}>{d.label}</div>
            </div>
          ))}
        </div>
      </div>

      <p className="font-mono text-[10px] text-muted-foreground">
        Tính từ {recordings.length} bản ghi gần nhất · trục phợi tối đa {maxCount} bản ghi/ngày
      </p>
    </div>
  );
}
