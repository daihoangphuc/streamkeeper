import { memo, useMemo } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronRight, Play } from "lucide-react";

import { PlatformDot, StatusPill } from "@/components/badges";
import { RecordingThumb } from "@/components/recording-thumb";
import { TargetAvatar } from "@/components/target-avatar";
import type { RecordingOut, TargetOut } from "@/lib/api-types";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { type Lang, useLang, useT } from "@/lib/i18n";
import {
  cancelPlaybackPrefetch,
  prefetchPlayback,
  schedulePlaybackPrefetch,
} from "@/lib/playback-prefetch";
import { getWatchProgressPct } from "@/lib/player-prefs";
import { formatRecordingTitle, isDeleting } from "@/lib/recording-display";
import { cn } from "@/lib/utils";

type InspectSearch = {
  inspectUser: string;
  inspectEmail?: string;
  preview?: "user";
};

const OFF_SCREEN_ROW_STYLE = {
  contentVisibility: "auto",
  containIntrinsicSize: "auto 76px",
} as const;

const TargetRecordingRow = memo(function TargetRecordingRow({
  item,
  target,
  lang,
  isCurrent,
  eagerThumb,
  deferOffscreenPaint,
  inspectSearch,
  nowPlayingLabel,
}: {
  item: RecordingOut;
  target: TargetOut | null;
  lang: Lang;
  isCurrent: boolean;
  eagerThumb: boolean;
  deferOffscreenPaint: boolean;
  inspectSearch: InspectSearch | undefined;
  nowPlayingLabel: string;
}) {
  const deleting = isDeleting(item);
  const watchedPct = getWatchProgressPct(item.id, item.duration_seconds);
  const itemTitle = formatRecordingTitle({
    recording: item,
    target,
    lang,
    includeCreator: false,
  });

  return (
    <Link
      to="/recordings/$id"
      params={{ id: item.id }}
      search={inspectSearch as never}
      aria-current={isCurrent ? "page" : undefined}
      style={deferOffscreenPaint ? OFF_SCREEN_ROW_STYLE : undefined}
      onMouseEnter={() => {
        if (!isCurrent && !deleting) schedulePlaybackPrefetch(item.id);
      }}
      onMouseLeave={() => {
        if (!isCurrent) cancelPlaybackPrefetch(item.id);
      }}
      onPointerDown={() => {
        if (!isCurrent && !deleting) prefetchPlayback(item.id);
      }}
      className={cn(
        "group/rec flex items-start gap-2.5 px-3 py-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary",
        isCurrent ? "border-s-2 border-s-primary-fill bg-coral-soft/65" : "hover:bg-surface-2/60",
        deleting && "opacity-70",
      )}
    >
      <div className="relative aspect-video w-28 shrink-0 overflow-hidden rounded-lg bg-brand-obsidian sm:w-32">
        <RecordingThumb
          recordingId={item.id}
          thumbnailKey={item.thumbnail_key}
          thumbnailUrl={item.thumbnail_url}
          eager={eagerThumb}
        />
        {isCurrent ? (
          <span className="pointer-events-none absolute inset-0 grid place-items-center bg-brand-obsidian/50">
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary-fill text-primary-fill-foreground shadow">
              <Play className="h-3 w-3 translate-x-0.5 fill-current" aria-hidden="true" />
            </span>
          </span>
        ) : null}
        <span
          dir="ltr"
          className="absolute bottom-1 end-1 rounded bg-brand-obsidian/85 px-1 py-0.5 font-mono text-[10px] leading-none tabular-nums text-white"
        >
          {fmtDuration(item.duration_seconds)}
        </span>
        {watchedPct > 0 ? (
          <span className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-white/20">
            <span
              className="block h-full origin-left bg-primary-fill rtl:origin-right"
              style={{
                transform: `scaleX(${Math.min(1, Math.max(0, watchedPct / 100))})`,
              }}
            />
          </span>
        ) : null}
      </div>

      <div className="min-w-0 flex-1">
        <div
          className={cn(
            "line-clamp-2 text-xs font-medium leading-snug transition-colors",
            isCurrent ? "text-primary" : "text-foreground group-hover/rec:text-primary",
          )}
        >
          {itemTitle}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
          <span>{fmtAgo(item.created_at)}</span>
          <span aria-hidden="true">·</span>
          <span>{fmtBytes(item.file_size_bytes)}</span>
        </div>
        {isCurrent ? (
          <div className="mt-1 font-mono text-[10px] font-medium text-primary">
            {nowPlayingLabel}
          </div>
        ) : item.state !== "active" ? (
          <div className="mt-1">
            <StatusPill status={deleting ? "deleting" : item.state} friendly />
          </div>
        ) : null}
      </div>
    </Link>
  );
});

export const TargetRecordingsList = memo(function TargetRecordingsList({
  target,
  recordings,
  currentRecordingId,
  loading = false,
  hasMore = false,
  inspectUserId = null,
  inspectEmail = null,
  isUserPreview = false,
}: {
  target: TargetOut | null;
  recordings: RecordingOut[];
  currentRecordingId: string;
  loading?: boolean;
  hasMore?: boolean;
  inspectUserId?: string | null;
  inspectEmail?: string | null;
  isUserPreview?: boolean;
}) {
  const tr = useT();
  const lang = useLang();

  const inspectSearch = useMemo<InspectSearch | undefined>(
    () =>
      inspectUserId
        ? {
            inspectUser: inspectUserId,
            ...(inspectEmail ? { inspectEmail } : {}),
            ...(isUserPreview ? { preview: "user" as const } : {}),
          }
        : undefined,
    [inspectUserId, inspectEmail, isUserPreview],
  );

  const targetId = target?.id ?? recordings[0]?.target_id ?? null;
  const heading = target
    ? tr("recording.channelVideos", { username: target.username })
    : tr("page.recordings.title");
  const nowPlayingLabel = tr("recording.nowPlaying");

  return (
    <section className="panel flex flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          {target ? (
            <TargetAvatar
              username={target.username}
              displayName={target.display_name}
              avatarUrl={target.avatar_url}
              live={target.is_live}
              size={28}
            />
          ) : null}
          <div className="min-w-0">
            <h2 className="truncate text-xs font-semibold text-foreground">{heading}</h2>
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
              {target ? <PlatformDot platform={target.platform} /> : null}
              <span className="font-mono text-[10px] tabular-nums">
                {recordings.length}
                {hasMore ? "+" : ""}
              </span>
            </div>
          </div>
        </div>
        {targetId ? (
          <Link
            to="/targets/$id"
            params={{ id: targetId }}
            search={inspectSearch as never}
            className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-primary"
          >
            <span>{tr("recording.viewAllVideos")}</span>
            <ChevronRight className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        ) : null}
      </div>

      {loading && recordings.length === 0 ? (
        <div className="space-y-2.5 p-3">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="flex gap-2.5">
              <div className="sk-shimmer aspect-video w-28 shrink-0 rounded-md" />
              <div className="min-w-0 flex-1 space-y-1.5 py-0.5">
                <div className="sk-shimmer h-3.5 w-5/6 rounded" />
                <div className="sk-shimmer h-3 w-2/3 rounded" />
              </div>
            </div>
          ))}
        </div>
      ) : recordings.length === 0 ? (
        <div className="px-3.5 py-6 text-center text-xs text-muted-foreground">
          {tr("recordings.zeroRecordings")}
        </div>
      ) : (
        <div className="max-h-[460px] divide-y divide-border-subtle overflow-y-auto lg:max-h-[calc(100vh-15rem)]">
          {recordings.map((item, idx) => (
            <TargetRecordingRow
              key={item.id}
              item={item}
              target={target}
              lang={lang}
              isCurrent={item.id === currentRecordingId}
              eagerThumb={idx < 5}
              deferOffscreenPaint={idx >= 6}
              inspectSearch={inspectSearch}
              nowPlayingLabel={nowPlayingLabel}
            />
          ))}
        </div>
      )}

      {hasMore && targetId ? (
        <Link
          to="/targets/$id"
          params={{ id: targetId }}
          search={inspectSearch as never}
          className="flex items-center justify-center gap-1 border-t border-border-subtle px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-2/50 hover:text-primary"
        >
          <span>{tr("recording.viewAllVideos")}</span>
          <ChevronRight className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />
        </Link>
      ) : null}
    </section>
  );
});
