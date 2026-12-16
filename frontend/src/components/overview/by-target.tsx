import { memo, useMemo } from "react";
import { ChevronDown } from "lucide-react";

import { TargetActionMenu } from "@/components/overview/target-action-menu";
import type { RecordingOut, TargetOut, TargetStorageOut } from "@/lib/api-types";
import { fmtBytes } from "@/lib/format";
import { cn } from "@/lib/utils";

type TargetRow = {
  key: string;
  targetId: string | null;
  username: string;
  displayName: string | null;
  status: string | null;
  bytes: number;
  count: number;
};

export const ByTarget = memo(function ByTarget({
  recordings,
  targetByRecording,
  topTargets,
  targets,
}: {
  recordings: RecordingOut[];
  targetByRecording: Map<string, TargetOut>;
  topTargets?: TargetStorageOut[];
  targets?: TargetOut[];
}) {
  // Prefer DB-aggregated all-time topTargets; fall back to client-side slice for tests.
  const { rows, max } = useMemo(() => {
    const byUsername = new Map<string, TargetOut>();
    if (targets) {
      for (const t of targets) {
        byUsername.set(t.username.toLowerCase(), t);
      }
    }
    if (topTargets && topTargets.length > 0) {
      const normalized: TargetRow[] = topTargets.slice(0, 8).map((item, idx) => {
        const matched = byUsername.get(item.username.toLowerCase());
        const resolvedId = item.target_id ?? matched?.id ?? null;
        return {
          key: resolvedId ?? `${item.username}-${idx}`,
          targetId: resolvedId,
          username: item.username,
          displayName: item.display_name ?? matched?.display_name ?? null,
          status: item.status ?? matched?.status ?? null,
          bytes: item.bytes,
          count: item.count,
        };
      });
      const maxBytes = Math.max(1, ...normalized.map((r) => r.bytes));
      return { rows: normalized, max: maxBytes };
    }
    const totals = new Map<
      string,
      {
        targetId: string | null;
        username: string;
        displayName: string | null;
        status: string | null;
        bytes: number;
        count: number;
      }
    >();
    for (const r of recordings) {
      const t = targetByRecording.get(r.id);
      const username = t?.username ?? "unknown";
      const mapKey = t?.id ?? username;
      const cur = totals.get(mapKey) ?? {
        targetId: t?.id ?? r.target_id ?? null,
        username,
        displayName: t?.display_name ?? null,
        status: t?.status ?? null,
        bytes: 0,
        count: 0,
      };
      cur.bytes += r.file_size_bytes ?? 0;
      cur.count += 1;
      totals.set(mapKey, cur);
    }
    const sorted: TargetRow[] = [...totals.entries()]
      .sort((a, b) => b[1].bytes - a[1].bytes)
      .slice(0, 8)
      .map(([key, stat]) => ({ key, ...stat }));
    const maxBytes = Math.max(1, ...sorted.map((r) => r.bytes));
    return { rows: sorted, max: maxBytes };
  }, [recordings, targetByRecording, topTargets, targets]);

  if (rows.length === 0) {
    return (
      <div className="py-8 text-center text-xs text-muted-foreground">
        No data to summarize yet.
      </div>
    );
  }

  return (
    <div className="space-y-1">
      {rows.map((row) => {
        const ratio = Math.max(0, Math.min(1, row.bytes / max));
        return (
          <TargetActionMenu
            key={row.key}
            targetId={row.targetId}
            username={row.username}
            displayName={row.displayName}
            status={row.status}
            recordingCount={row.count}
            align="start"
            triggerClassName={cn(
              "group -mx-2 block w-[calc(100%+1rem)] rounded-xl px-2 py-1.5 text-left transition-[background-color,box-shadow,transform] duration-150",
              "hover:bg-surface-2/80 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              "aria-expanded:bg-surface-2/95 aria-expanded:ring-1 aria-expanded:ring-border-accent-coral/60",
            )}
          >
            {({ open }) => (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 font-mono text-[11px]">
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span className="truncate font-medium text-foreground transition-colors group-hover:text-primary">
                      @{row.username}
                    </span>
                    {row.status === "archived" ? (
                      <span className="shrink-0 rounded bg-surface-2 px-1.5 py-px text-[10px] font-normal text-muted-foreground">
                        archived
                      </span>
                    ) : null}
                    <ChevronDown
                      className={cn(
                        "h-3 w-3 shrink-0 text-muted-foreground/75 transition-transform duration-150 group-hover:text-primary",
                        open && "rotate-180 text-primary",
                      )}
                      aria-hidden="true"
                    />
                  </span>
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    {fmtBytes(row.bytes)} · {row.count}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-surface-2">
                  <div
                    className="h-full origin-left rounded-full bg-gradient-to-r from-cobalt via-primary-fill/80 to-primary-fill transition-transform duration-300"
                    style={{ transform: `scaleX(${ratio})` }}
                  />
                </div>
              </div>
            )}
          </TargetActionMenu>
        );
      })}
    </div>
  );
});
