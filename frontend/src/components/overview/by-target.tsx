import { useMemo } from "react";
import { fmtBytes } from "@/lib/format";
import type { RecordingOut, TargetOut } from "@/lib/api-types";

export function ByTarget({
  recordings,
  targetByRecording,
}: {
  recordings: RecordingOut[];
  targetByRecording: Map<string, TargetOut>;
}) {
  // Pure aggregation over cache-stable props; avoid recomputing on every SSE frame.
  const { rows, max } = useMemo(() => {
    const totals = new Map<string, number>();
    for (const r of recordings) {
      const key = targetByRecording.get(r.id)?.username ?? "không xác định";
      totals.set(key, (totals.get(key) ?? 0) + (r.file_size_bytes ?? 0));
    }
    const rows = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const max = Math.max(1, ...rows.map(([, v]) => v));
    return { rows, max };
  }, [recordings, targetByRecording]);

  if (rows.length === 0) {
    return (
      <div className="py-8 text-center text-xs text-muted-foreground">
        Chưa có dữ liệu để tổng hợp.
      </div>
    );
  }

  return (
    <>
      {rows.map(([username, bytes]) => (
        <div key={username} className="space-y-1">
          <div className="flex items-baseline justify-between font-mono text-[11px]">
            <span className="truncate">@{username}</span>
            <span className="text-muted-foreground">{fmtBytes(bytes)}</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-background">
            <div
              className="h-full bg-gradient-to-r from-primary/50 to-primary"
              style={{ width: `${(bytes / max) * 100}%` }}
            />
          </div>
        </div>
      ))}
    </>
  );
}
