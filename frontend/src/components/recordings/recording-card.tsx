import { Link } from "@tanstack/react-router";

import { PlatformDot, StatusPill } from "@/components/badges";
import { RecordingThumb } from "@/components/recording-thumb";
import { Checkbox } from "@/components/ui/checkbox";
import { DeleteProgressBar } from "@/components/upload-progress";
import type { RecordingOut, SessionOut, TargetOut } from "@/lib/api-types";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { prefetchPlayback } from "@/lib/playback-prefetch";
import { isDeleting, storageKeyLabel } from "@/lib/recording-display";
import { cn } from "@/lib/utils";

export type JoinedRecording = {
  recording: RecordingOut;
  session: SessionOut | null;
  target: TargetOut | null;
};

export type DeleteProgressSnapshot = {
  percent: number;
  done: number;
  total: number;
  state: string;
  error: string | null;
};

export function RecordingCard({
  row,
  selected,
  onToggle,
  progress,
  eager = false,
}: {
  row: JoinedRecording;
  selected: boolean;
  onToggle: () => void;
  eager?: boolean;
  progress: DeleteProgressSnapshot | null;
}) {
  const tr = useT();
  const r = row.recording;
  return (
    <div
      style={{ contentVisibility: "auto", containIntrinsicSize: "auto 320px" }}
      className={cn(
        "panel group overflow-hidden transition hover:border-primary/40",
        selected && "border-primary/60",
      )}
    >
      <div className="relative">
        <Link
          to="/recordings/$id"
          params={{ id: r.id }}
          onMouseEnter={() => prefetchPlayback(r.id)}
          className="scanline relative block aspect-video overflow-hidden bg-black"
        >
          <div className="h-full w-full transition duration-500 group-hover:scale-105">
            <RecordingThumb
              recordingId={r.id}
              thumbnailKey={r.thumbnail_key}
              thumbnailUrl={r.thumbnail_url}
              eager={eager}
            />
          </div>
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/80 to-transparent" />
          <span className="absolute left-2 top-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-primary backdrop-blur">
            {r.format}
          </span>
          <span className="absolute bottom-2 right-2 rounded bg-background/85 px-1.5 py-0.5 font-mono text-[10px]">
            {fmtDuration(r.duration_seconds)}
          </span>
          {r.state !== "active" ? (
            <span className="absolute right-2 top-10">
              <StatusPill status={isDeleting(r) ? "deleting" : r.state} />
            </span>
          ) : null}
        </Link>
        <div className="absolute right-2 top-2 rounded bg-background/85 p-1 backdrop-blur">
          <Checkbox checked={selected} onCheckedChange={onToggle} aria-label="Chọn bản ghi" />
        </div>
      </div>

      <div className="space-y-1 p-4">
        <Link to="/recordings/$id" params={{ id: r.id }} className="block">
          <div className="truncate text-sm font-medium hover:text-primary">
            {storageKeyLabel(r.storage_key)}
          </div>
        </Link>
        <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
          {row.target ? <PlatformDot platform={row.target.platform} /> : null}
          <span className="truncate">
            {row.target ? `@${row.target.username}` : tr("recordings.targetUnknown")}
          </span>
        </div>
        <div className="font-mono text-[11px] text-muted-foreground">
          {fmtBytes(r.file_size_bytes)} · {r.resolution ?? "—"} · {r.format} · {r.storage_tier}
        </div>
        <div className="font-mono text-[11px] text-muted-foreground">{fmtAgo(r.created_at)}</div>
        {progress ? (
          <DeleteProgressBar
            progress={{ ...progress, recording_id: r.id, at: Date.now() }}
            className="pt-1"
          />
        ) : null}
      </div>
    </div>
  );
}
