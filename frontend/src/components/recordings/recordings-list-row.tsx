import { Link } from "@tanstack/react-router";

import { PlatformDot } from "@/components/badges";
import type {
  DeleteProgressSnapshot,
  JoinedRecording,
} from "@/components/recordings/recording-card";
import { Checkbox } from "@/components/ui/checkbox";
import { DeleteProgressBar } from "@/components/upload-progress";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { cancelPlaybackPrefetch, schedulePlaybackPrefetch } from "@/lib/playback-prefetch";
import { storageKeyLabel } from "@/lib/recording-display";
import { cn } from "@/lib/utils";

const LIST_GRID =
  "grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 lg:grid-cols-[28px_minmax(0,3fr)_120px_110px_110px_120px] lg:items-center lg:gap-4";
const LIST_CELL =
  "col-start-2 flex items-center justify-between gap-3 lg:col-start-auto lg:block lg:min-w-0";
const LIST_LABEL = "data-label lg:hidden";

export function RecordingsListTable({
  rows,
  selected,
  deleteProgress,
  onToggle,
}: {
  rows: JoinedRecording[];
  selected: Set<string>;
  deleteProgress: Record<string, DeleteProgressSnapshot | undefined>;
  onToggle: (id: string) => void;
}) {
  const tr = useT();

  return (
    <section className="panel overflow-hidden">
      <div
        className={cn(LIST_GRID, "hidden border-b border-border px-5 py-2.5 data-label lg:grid")}
      >
        <span />
        <span>storage_key</span>
        <span>duration</span>
        <span>size</span>
        <span>format</span>
        <span>created</span>
      </div>
      <div className="divide-y divide-border">
        {rows.map((row) => {
          const progress = deleteProgress[row.recording.id] ?? null;
          return (
            <div
              key={row.recording.id}
              className="px-4 py-3 transition hover:bg-surface-2/40 sm:px-5"
            >
              <div className={LIST_GRID}>
                <Checkbox
                  checked={selected.has(row.recording.id)}
                  onCheckedChange={() => onToggle(row.recording.id)}
                  aria-label="Chọn bản ghi"
                />
                <Link
                  to="/recordings/$id"
                  params={{ id: row.recording.id }}
                  onMouseEnter={() => schedulePlaybackPrefetch(row.recording.id)}
                  onMouseLeave={() => cancelPlaybackPrefetch(row.recording.id)}
                  className="min-w-0"
                >
                  <div className="truncate text-sm hover:text-primary">
                    {storageKeyLabel(row.recording.storage_key)}
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                    {row.target ? <PlatformDot platform={row.target.platform} /> : null}
                    {row.target ? `@${row.target.username}` : tr("recordings.targetUnknown")}
                  </div>
                </Link>
                <div className={LIST_CELL}>
                  <span className={LIST_LABEL}>duration</span>
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {fmtDuration(row.recording.duration_seconds)}
                  </span>
                </div>
                <div className={LIST_CELL}>
                  <span className={LIST_LABEL}>size</span>
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {fmtBytes(row.recording.file_size_bytes)}
                  </span>
                </div>
                <div className={LIST_CELL}>
                  <span className={LIST_LABEL}>format</span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {row.recording.format}
                  </span>
                </div>
                <div className={LIST_CELL}>
                  <span className={LIST_LABEL}>created</span>
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {fmtAgo(row.recording.created_at)}
                  </span>
                </div>
              </div>
              {progress ? (
                <DeleteProgressBar
                  progress={{ ...progress, recording_id: row.recording.id, at: Date.now() }}
                  className="mt-2"
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
