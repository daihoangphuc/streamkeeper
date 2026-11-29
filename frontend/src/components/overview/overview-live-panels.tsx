import { Link } from "@tanstack/react-router";
import { ChevronRight, Pause, Play, Trash2 } from "lucide-react";

import { LiveBadge, PlatformDot, StatusPill } from "@/components/badges";
import { PanelHeader, eventColor } from "@/components/overview/kpi";
import { TargetAvatar } from "@/components/target-avatar";
import { Button } from "@/components/ui/button";
import type { LiveEvent } from "@/hooks/use-live-events";
import type { SessionOut, TargetOut } from "@/lib/api-types";
import { fmtAgo, fmtTime } from "@/lib/format";
import { useT } from "@/lib/i18n";

export function OverviewLivePanels({
  initialLoading,
  liveTargets,
  sessionByTarget,
  activeSessions,
  targetById,
  liveEvents,
  paused,
  streamStatus,
  streamError,
  onTogglePaused,
  onClearEvents,
}: {
  initialLoading: boolean;
  liveTargets: TargetOut[];
  sessionByTarget: Map<string, SessionOut>;
  activeSessions: SessionOut[];
  targetById: Map<string, TargetOut>;
  liveEvents: LiveEvent[];
  paused: boolean;
  streamStatus: string;
  streamError: string | null;
  onTogglePaused: () => void;
  onClearEvents: () => void;
}) {
  const tr = useT();

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <section className="panel">
        <PanelHeader
          eyebrow="Live"
          title={tr("overview.broadcastingNow")}
          action={
            <Link to="/targets" className="text-xs text-muted-foreground hover:text-foreground">
              All targets
            </Link>
          }
        />
        {initialLoading ? (
          <div className="space-y-3 p-5">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="h-14 animate-pulse rounded bg-surface-2" />
            ))}
          </div>
        ) : (
          <div className="max-h-[420px] divide-y divide-border overflow-y-auto">
            {liveTargets.map((t) => {
              const sess = sessionByTarget.get(t.id);
              return (
                <div key={t.id} className="flex items-center gap-3 px-4 py-3.5 sm:px-5">
                  <TargetAvatar
                    username={t.username}
                    displayName={t.display_name}
                    avatarUrl={t.avatar_url}
                    live
                    size={40}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <PlatformDot platform={t.platform} />
                      <span className="truncate font-medium">@{t.username}</span>
                      <LiveBadge live />
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                      {t.quality_pref} ·{" "}
                      {sess?.started_at
                        ? `started ${fmtAgo(sess.started_at)}`
                        : tr("overview.noSession")}
                    </div>
                  </div>
                  <Link
                    to="/targets/$id"
                    params={{ id: t.id }}
                    aria-label={`Xem @${t.username}`}
                    className="touch-expand grid h-8 w-8 shrink-0 place-items-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <ChevronRight className="h-4 w-4" aria-hidden="true" />
                  </Link>
                </div>
              );
            })}
            {liveTargets.length === 0 ? (
              <div className="p-10 text-center text-sm text-muted-foreground">
                {tr("overview.empty.live")}
              </div>
            ) : null}
          </div>
        )}
      </section>

      <section className="panel">
        <PanelHeader eyebrow="Recording" title={tr("overview.activeSessions")} />
        <div className="max-h-[420px] space-y-3 overflow-y-auto px-4 pb-5 pt-3 sm:px-5">
          {activeSessions.map((s) => {
            const t = targetById.get(s.target_id);
            return (
              <div key={s.id} className="panel-raised p-3">
                <div className="flex items-center gap-2">
                  {t ? <PlatformDot platform={t.platform} /> : null}
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">
                    @{t?.username ?? "—"}
                  </span>
                  <StatusPill status={s.status} />
                </div>
                <div className="mt-2 flex items-baseline justify-between font-mono text-[11px] tabular-nums text-muted-foreground">
                  <span>{s.quality ?? "—"}</span>
                  <span>{s.started_at ? fmtAgo(s.started_at) : "—"}</span>
                </div>
              </div>
            );
          })}
          {!initialLoading && activeSessions.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              {tr("overview.empty.sessions")}
            </div>
          ) : null}
        </div>
      </section>

      <section className="panel">
        <PanelHeader
          eyebrow="Event stream"
          title={tr("overview.eventStream")}
          action={
            <div className="flex items-center gap-1.5">
              <span
                className={`h-1.5 w-1.5 rounded-full ${paused ? "bg-muted-foreground" : "pulse-live bg-live"}`}
                aria-hidden="true"
              />
              <span className="mr-1 data-label">{paused ? "paused" : "live"}</span>
              <Button
                type="button"
                variant="outline"
                size="iconSm"
                onClick={onTogglePaused}
                aria-label={paused ? "Resume stream" : "Pause stream"}
                title={paused ? "Resume stream" : "Pause stream"}
                className="h-6 w-6 text-muted-foreground"
              >
                {paused ? (
                  <Play className="h-3 w-3 fill-current" aria-hidden="true" />
                ) : (
                  <Pause className="h-3 w-3" aria-hidden="true" />
                )}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="iconSm"
                onClick={onClearEvents}
                aria-label="Clear event stream"
                title="Clear"
                className="h-6 w-6 text-muted-foreground"
              >
                <Trash2 className="h-3 w-3" aria-hidden="true" />
              </Button>
            </div>
          }
        />
        {streamError ? (
          <div className="border-b border-border bg-destructive/10 px-4 py-2 font-mono text-[10px] text-destructive sm:px-5">
            {streamError}
          </div>
        ) : (
          <div className="border-b border-border bg-surface-2/40 px-4 py-2 font-mono text-[10px] text-muted-foreground sm:px-5">
            {tr("overview.streamLive").replace("{status}", streamStatus)}
          </div>
        )}
        <ol className="relative max-h-[420px] space-y-3 overflow-y-auto px-4 pb-5 pt-3 sm:px-5">
          <span
            className="absolute bottom-3 left-[22px] top-4 w-px bg-border sm:left-[26px]"
            aria-hidden="true"
          />
          {liveEvents.slice(0, 20).map((e) => (
            <li key={e.id} className="relative flex gap-3">
              <span className="mt-1 grid h-3 w-3 shrink-0 place-items-center rounded-full border border-border bg-surface">
                <span className={`h-1.5 w-1.5 rounded-full ${eventColor(e.type)}`} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-xs">
                  <span className="data-label tabular-nums">{fmtTime(e.at)}</span>
                  <span className="font-mono text-[10px] text-primary">{e.type}</span>
                </div>
                <div className="mt-0.5 truncate text-xs">
                  {e.target ? <span className="font-medium">@{e.target.username}</span> : null}
                  {e.target ? <span className="text-muted-foreground"> · </span> : null}
                  <span className="text-muted-foreground">{e.message}</span>
                </div>
              </div>
            </li>
          ))}
          {liveEvents.length === 0 ? (
            <li className="py-10 text-center text-xs text-muted-foreground">
              {tr("overview.empty.events")}
            </li>
          ) : null}
        </ol>
      </section>
    </div>
  );
}
