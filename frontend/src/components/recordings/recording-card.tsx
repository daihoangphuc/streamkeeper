import { Link } from "@tanstack/react-router";
import { Play } from "lucide-react";
import { memo } from "react";

import { PlatformDot, StatusPill } from "@/components/badges";
import { RecordingThumb } from "@/components/recording-thumb";
import { Checkbox } from "@/components/ui/checkbox";
import { DeleteProgressBar } from "@/components/upload-progress";
import { useDeleteProgress } from "@/hooks/use-live-events";
import type { RecordingOut, SessionOut, TargetOut } from "@/lib/api-types";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { useLang, useT } from "@/lib/i18n";
import {
  cancelPlaybackPrefetch,
  prefetchPlayback,
  schedulePlaybackPrefetch,
} from "@/lib/playback-prefetch";
import { getWatchProgressPct } from "@/lib/player-prefs";
import { formatRecordingTitle, isDeleting } from "@/lib/recording-display";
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

export const RecordingCard = memo(function RecordingCard({
  row,
  selected,
  onToggle,
  progress,
  eager = false,
  highPriority = false,
  isAdmin = false,
}: {
  row: JoinedRecording;
  selected: boolean;
  onToggle: (id: string) => void;
  eager?: boolean;
  highPriority?: boolean;
  progress?: DeleteProgressSnapshot | null;
  isAdmin?: boolean;
}) {
  const tr = useT();
  const lang = useLang();
  const r = row.recording;
  const liveProgress = useDeleteProgress(r.id);
  const activeProgress = progress ?? liveProgress;
  const deleting = isDeleting(r) || Boolean(activeProgress && activeProgress.state !== "deleted");
  const watchedPct = getWatchProgressPct(r.id, r.duration_seconds);
  const title = formatRecordingTitle({
    recording: r,
    session: row.session,
    target: row.target,
    lang,
  });
  return (
    <div
      className={cn(
        "panel group overflow-hidden transition-[border-color,box-shadow] duration-150 hover:border-border-accent-coral",
        !eager && "cv-card",
        selected && "border-border-accent-coral ring-1 ring-coral-border",
        deleting && "opacity-75",
      )}
    >
      <div className="relative">
        <Link
          to="/recordings/$id"
          params={{ id: r.id }}
          onMouseEnter={() => schedulePlaybackPrefetch(r.id)}
          onMouseLeave={() => cancelPlaybackPrefetch(r.id)}
          onPointerDown={() => prefetchPlayback(r.id)}
          className="scanline relative block aspect-video overflow-hidden bg-black"
        >
          <div className="h-full w-full transition-transform duration-500 group-hover:scale-105">
            <RecordingThumb
              recordingId={r.id}
              thumbnailKey={r.thumbnail_key}
              thumbnailUrl={r.thumbnail_url}
              eager={eager}
              highPriority={highPriority}
            />
          </div>
          {!deleting ? (
            <span className="pointer-events-none absolute inset-0 grid place-items-center bg-black/25 opacity-0 transition-opacity duration-200 group-hover:opacity-100">
              <span className="flex h-11 w-11 items-center justify-center rounded-full bg-primary-fill text-primary-fill-foreground shadow-(--shadow-primary-hover) transition-transform duration-200 group-hover:scale-105">
                <Play className="h-4.5 w-4.5 translate-x-0.5 fill-current" aria-hidden="true" />
              </span>
            </span>
          ) : null}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/80 to-transparent" />
          {isAdmin ? (
            <span className="absolute start-2 top-2 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-white/90 backdrop-blur">
              {r.format}
            </span>
          ) : null}
          <span
            dir="ltr"
            className="absolute bottom-2 end-2 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-white/95 backdrop-blur-xs"
          >
            {fmtDuration(r.duration_seconds)}
          </span>
          {r.state !== "active" ? (
            <span className="absolute end-2 top-10">
              <StatusPill status={isDeleting(r) ? "deleting" : r.state} friendly={!isAdmin} />
            </span>
          ) : null}
          {watchedPct > 0 ? (
            <span className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-1 bg-white/20">
              <span
                className="block h-full origin-left rtl:origin-right bg-primary-fill"
                style={{ transform: `scaleX(${Math.min(1, Math.max(0, watchedPct / 100))})` }}
              />
            </span>
          ) : null}
        </Link>
        <div className="touch-expand absolute end-2 top-2 rounded-[9px] border border-border-subtle bg-popover/90 p-1.5 backdrop-blur-md">
          <Checkbox
            checked={selected}
            onCheckedChange={() => onToggle(r.id)}
            aria-label={tr("recordings.selectItemAria", { title })}
          />
        </div>
      </div>

      <div className="space-y-1 p-4">
        <Link
          to="/recordings/$id"
          params={{ id: r.id }}
          onMouseEnter={() => schedulePlaybackPrefetch(r.id)}
          onMouseLeave={() => cancelPlaybackPrefetch(r.id)}
          onPointerDown={() => prefetchPlayback(r.id)}
          className="block"
        >
          <div className="truncate text-sm font-medium hover:text-primary">{title}</div>
        </Link>
        <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
          {row.target ? <PlatformDot platform={row.target.platform} /> : null}
          <span className="truncate">
            {row.target
              ? row.target.display_name || `@${row.target.username}`
              : tr("recordings.targetUnknown")}
          </span>
        </div>
        {isAdmin ? (
          <>
            <div className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {fmtBytes(r.file_size_bytes)} · {r.resolution ?? "—"} · {r.format} · {r.storage_tier}
            </div>
            <div className="font-mono text-[11px] text-muted-foreground">
              {fmtAgo(r.created_at)}
            </div>
          </>
        ) : (
          <div className="text-xs tabular-nums text-muted-foreground">
            {fmtAgo(r.created_at)} · {fmtBytes(r.file_size_bytes)}
            {r.resolution ? ` · ${r.resolution}` : ""}
          </div>
        )}
        {activeProgress ? <DeleteProgressBar progress={activeProgress} className="pt-1" /> : null}
      </div>
    </div>
  );
});
