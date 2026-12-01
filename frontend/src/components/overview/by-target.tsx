import { useMemo } from "react";
import { fmtBytes } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import type { RecordingOut, TargetOut } from "@/lib/api-types";

export function ByTarget({
  recordings,
  targetByRecording,
}: {
  recordings: RecordingOut[];
  targetByRecording: Map<string, TargetOut>;
}) {
  const vi = useLang() !== "en";
  // Pure aggregation over cache-stable props; avoid recomputing on every SSE frame.
  const { rows, max } = useMemo(() => {
    const totals = new Map<string, number>();
    const unknownLabel = vi ? "không xác định" : "unknown";
    for (const r of recordings) {
      const key = targetByRecording.get(r.id)?.username ?? unknownLabel;
      totals.set(key, (totals.get(key) ?? 0) + (r.file_size_bytes ?? 0));
    }
    const rows = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const max = Math.max(1, ...rows.map(([, v]) => v));
    return { rows, max };
  }, [recordings, targetByRecording, vi]);

  if (rows.length === 0) {
    return (
      <div className="py-8 text-center text-xs text-muted-foreground">
        {vi ? "Chưa có dữ liệu để tổng hợp." : "No data to summarize yet."}
      </div>
    );
  }

  return (
    <>
      {rows.map(([username, bytes]) => {
        const ratio = Math.max(0, Math.min(1, bytes / max));
        return (
          <div key={username} className="space-y-1">
            <div className="flex items-baseline justify-between gap-2 font-mono text-[11px]">
              <span className="min-w-0 flex-1 truncate">@{username}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">{fmtBytes(bytes)}</span>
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
