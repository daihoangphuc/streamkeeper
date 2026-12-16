import { memo } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronDown } from "lucide-react";

import { PlatformDot } from "@/components/badges";
import { PanelHeader } from "@/components/overview/kpi";
import { TargetActionMenu } from "@/components/overview/target-action-menu";
import { RecordingThumb } from "@/components/recording-thumb";
import type { RecordingOut, TargetOut } from "@/lib/api-types";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { useLang, useT } from "@/lib/i18n";
import { formatRecordingTitle } from "@/lib/recording-display";
import { cn } from "@/lib/utils";

export const OverviewLatestRecordings = memo(function OverviewLatestRecordings({
  initialLoading,
  recordings,
  targetByRecording,
}: {
  initialLoading: boolean;
  recordings: RecordingOut[];
  targetByRecording: Map<string, TargetOut>;
}) {
  const tr = useT();
  const lang = useLang();

  return (
    <section className="panel">
      <PanelHeader
        eyebrow="Archive"
        title={tr("overview.latestRecordings")}
        action={
          <Link
            to="/recordings"
            className="text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            Full library
          </Link>
        }
      />
      <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 sm:p-5 lg:grid-cols-4">
        {recordings.slice(0, 4).map((r, idx) => {
          const t = targetByRecording.get(r.id) ?? null;
          const title = formatRecordingTitle({ recording: r, target: t, lang });
          return (
            <article
              key={r.id}
              className="group panel-raised flex flex-col overflow-hidden transition-colors hover:border-border-accent-coral"
            >
              <Link
                to="/recordings/$id"
                params={{ id: r.id }}
                className="block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <div className="scanline relative aspect-video overflow-hidden bg-brand-obsidian">
                  <div className="h-full w-full transition-transform duration-300 group-hover:scale-105">
                    <RecordingThumb
                      recordingId={r.id}
                      thumbnailKey={r.thumbnail_key}
                      thumbnailUrl={r.thumbnail_url}
                      eager={idx < 2}
                    />
                  </div>
                  <div className="absolute inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-brand-obsidian/90 to-transparent px-2.5 py-2 font-mono text-[10px]">
                    <span className="rounded bg-brand-obsidian/70 px-1.5 py-0.5 font-semibold uppercase text-white/95 backdrop-blur-xs">
                      {r.format}
                    </span>
                    <span className="tabular-nums text-white">
                      {fmtDuration(r.duration_seconds)}
                    </span>
                  </div>
                </div>
              </Link>
              <div className="flex flex-1 flex-col p-3.5">
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  {t ? <PlatformDot platform={t.platform} /> : null}
                  {t ? (
                    <TargetActionMenu
                      targetId={t.id}
                      username={t.username}
                      displayName={t.display_name}
                      status={t.status}
                      align="start"
                      triggerClassName="inline-flex min-w-0 max-w-full items-center gap-1 rounded px-1 -mx-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-surface-2 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-surface-2 aria-expanded:text-primary"
                    >
                      {({ open }) => (
                        <>
                          <span className="truncate">@{t.username}</span>
                          <ChevronDown
                            className={cn(
                              "h-3 w-3 shrink-0 opacity-75 transition-transform duration-150",
                              open && "rotate-180 opacity-100",
                            )}
                            aria-hidden="true"
                          />
                        </>
                      )}
                    </TargetActionMenu>
                  ) : (
                    <span className="truncate">—</span>
                  )}
                </div>
                <Link
                  to="/recordings/$id"
                  params={{ id: r.id }}
                  className="mt-1 line-clamp-1 font-display text-sm font-semibold text-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {title}
                </Link>
                <div className="mt-auto flex items-center justify-between pt-1.5 font-mono text-[10px] tabular-nums text-muted-foreground">
                  <span>{fmtBytes(r.file_size_bytes)}</span>
                  <span>{fmtAgo(r.created_at)}</span>
                </div>
              </div>
            </article>
          );
        })}
        {!initialLoading && recordings.length === 0 ? (
          <div className="col-span-full py-8 text-center text-xs text-muted-foreground">
            {tr("overview.empty.recordings")}
          </div>
        ) : null}
      </div>
    </section>
  );
});
