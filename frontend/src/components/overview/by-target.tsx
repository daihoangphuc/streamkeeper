import { useMemo } from "react";
import { fmtBytes } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import type { RecordingOut, TargetOut, TargetStorageOut } from "@/lib/api-types";

export function ByTarget({
  recordings,
  targetByRecording,
  topTargets,
}: {
  recordings: RecordingOut[];
  targetByRecording: Map<string, TargetOut>;
  topTargets?: TargetStorageOut[];
}) {
  const vi = useLang() === "vi";
  // Prefer DB-aggregated all-time topTargets; fall back to client-side slice for tests.
  const { rows, max } = useMemo(() => {
    if (topTargets && topTargets.length > 0) {
      const normalized = topTargets.slice(0, 8).map((item) => ({
        username: item.username,
        bytes: item.bytes,
        count: item.count,
      }));
      const maxBytes = Math.max(1, ...normalized.map((r) => r.bytes));
      return { rows: normalized, max: maxBytes };
    }
    const totals = new Map<string, { bytes: number; count: number }>();
    const unknownLabel = vi ? "không xác định" : "unknown";
    for (const r of recordings) {
      const key = targetByRecording.get(r.id)?.username ?? unknownLabel;
      const cur = totals.get(key) ?? { bytes: 0, count: 0 };
      cur.bytes += r.file_size_bytes ?? 0;
      cur.count += 1;
      totals.set(key, cur);
    }
    const sorted = [...totals.entries()]
      .sort((a, b) => b[1].bytes - a[1].bytes)
      .slice(0, 8)
      .map(([username, stat]) => ({ username, bytes: stat.bytes, count: stat.count }));
    const maxBytes = Math.max(1, ...sorted.map((r) => r.bytes));
    return { rows: sorted, max: maxBytes };
  }, [recordings, targetByRecording, topTargets, vi]);

  if (rows.length === 0) {
    return (
      <div className="py-8 text-center text-xs text-muted-foreground">
        {vi ? "Chưa có dữ liệu để tổng hợp." : "No data to summarize yet."}
      </div>
    );
  }

  return (
    <>
      {rows.map(({ username, bytes, count }) => {
        const ratio = Math.max(0, Math.min(1, bytes / max));
        return (
          <div key={username} className="space-y-1">
            <div className="flex items-baseline justify-between gap-2 font-mono text-[11px]">
              <span className="min-w-0 flex-1 truncate">@{username}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {fmtBytes(bytes)} · {count}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-background">
              <div
                className="h-full origin-left bg-gradient-to-r from-primary/50 to-primary transition-transform duration-300"
                style={{ transform: `scaleX(${ratio})` }}
              />
            </div>
          </div>
        );
      })}
    </>
  );
}
