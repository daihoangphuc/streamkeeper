import { memo, useMemo } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronDown, Pause, Play, Trash2 } from "lucide-react";

import { LiveBadge, PlatformDot, StatusPill } from "@/components/badges";
import { PanelHeader, eventColor } from "@/components/overview/kpi";
import { TargetActionMenu } from "@/components/overview/target-action-menu";
import { TargetAvatar } from "@/components/target-avatar";
import { Button } from "@/components/ui/button";
import { useLiveEvents, useLiveOverrides } from "@/hooks/use-live-events";
import type { SessionOut, TargetOut } from "@/lib/api-types";
import { fmtAgo, fmtTime } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

function OverviewEventStreamPanel() {
  const tr = useT();
  const { events, paused, status, error, togglePaused, clear } = useLiveEvents();

  return (
    <section className="panel">
      <PanelHeader
        eyebrow="Event stream"
        title={tr("overview.eventStream")}
        action={
          <div className="flex items-center gap-1.5">
            <span
              className={`h-1.5 w-1.5 rounded-full ${paused ? "bg-muted-foreground" : "pulse-live bg-live text-live"}`}
              aria-hidden="true"
            />
            <span className="mr-1 data-label">{paused ? "paused" : "live"}</span>
            <Button
              type="button"
              variant="outline"
              size="iconSm"
              onClick={togglePaused}
              aria-label={paused ? "Resume stream" : "Pause stream"}
              title={paused ? "Resume stream" : "Pause stream"}
              className="h-7 w-7 text-muted-foreground"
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
              onClick={clear}
              aria-label="Clear event stream"
              title="Clear"
              className="h-7 w-7 text-muted-foreground"
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
            </Button>
          </div>
        }
      />
      {error ? (
        <div
          role="alert"
          className="border-b border-border-subtle bg-destructive/10 px-4 py-2 font-mono text-[10px] text-destructive sm:px-5"
        >
          {error}
        </div>
      ) : (
        <div className="border-b border-border-subtle bg-surface-2/45 px-4 py-2 font-mono text-[10px] text-muted-foreground sm:px-5">
          {tr("overview.streamLive").replace("{status}", status)}
        </div>
      )}
      <div className="relative">
        <span
          className="pointer-events-none absolute bottom-3 left-[22px] top-4 w-px bg-border-subtle sm:left-[26px]"
          aria-hidden="true"
        />
        <ol className="relative max-h-[420px] space-y-3 overflow-y-auto px-4 pb-5 pt-3 sm:px-5">
          {events.slice(0, 20).map((e) => (
            <li key={e.id} className="relative flex gap-3">
              <span className="mt-1 grid h-3 w-3 shrink-0 place-items-center rounded-full border border-border-subtle bg-surface">
                <span className={`h-1.5 w-1.5 rounded-full ${eventColor(e.type)}`} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-xs">
                  <span className="data-label tabular-nums">{fmtTime(e.at)}</span>
                  <span className="rounded-md border border-coral-border bg-coral-soft px-1.5 py-px font-mono text-[10px] font-medium text-coral-text">
                    {e.type}
                  </span>
                </div>
                <div className="mt-0.5 flex items-baseline gap-1 truncate text-xs">
                  {e.target ? (
                    <>
                      <TargetActionMenu
                        targetId={e.target.id}
                        username={e.target.username}
                        align="start"
                        triggerClassName="inline-flex shrink-0 items-center gap-0.5 rounded px-0.5 font-medium text-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-expanded:text-primary"
                      >
                        {({ open }) => (
                          <>
                            <span>@{e.target!.username}</span>
                            <ChevronDown
                              className={cn(
                                "h-3 w-3 text-muted-foreground/75 transition-transform duration-150",
                                open && "rotate-180 text-primary",
                              )}
                              aria-hidden="true"
                            />
                          </>
                        )}
                      </TargetActionMenu>
                      <span className="text-muted-foreground">·</span>
                    </>
                  ) : null}
                  <span className="truncate text-muted-foreground">{e.message}</span>
                </div>
              </div>
            </li>
          ))}
          {events.length === 0 ? (
            <li className="py-10 text-center text-xs text-muted-foreground">
              {tr("overview.empty.events")}
            </li>
          ) : null}
        </ol>
      </div>
    </section>
  );
}

export const OverviewLivePanels = memo(function OverviewLivePanels({
  initialLoading,
  targets,
  sessionByTarget,
  activeSessions,
  targetById,
}: {
  initialLoading: boolean;
  targets: TargetOut[];
  sessionByTarget: Map<string, SessionOut>;
  activeSessions: SessionOut[];
  targetById: Map<string, TargetOut>;
}) {
  const tr = useT();
  const liveOverrides = useLiveOverrides();
  const liveTargets = useMemo(
    () => targets.filter((t) => liveOverrides[t.id] ?? t.is_live),
    [targets, liveOverrides],
  );

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <section className="panel">
        <PanelHeader
          eyebrow="Live"
          title={tr("overview.broadcastingNow")}
          action={
            <Link
              to="/targets"
              search={{ status: "live" }}
              className="text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              All live targets
            </Link>
          }
        />
        {initialLoading ? (
          <div className="space-y-3 p-5">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="sk-shimmer h-14 rounded bg-surface-2" />
            ))}
          </div>
        ) : (
          <div className="max-h-[420px] divide-y divide-border-subtle overflow-y-auto">
            {liveTargets.map((t) => {
              const sess = sessionByTarget.get(t.id);
              return (
                <TargetActionMenu
                  key={t.id}
                  targetId={t.id}
                  username={t.username}
                  displayName={t.display_name}
                  status={t.status}
                  align="end"
                  triggerClassName="group flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface-2/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-expanded:bg-surface-2/85 sm:px-5"
                >
                  {({ open }) => (
                    <>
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
                          <span className="truncate font-medium transition-colors group-hover:text-primary">
                            @{t.username}
                          </span>
                          <LiveBadge live />
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                          {t.quality_pref} ·{" "}
                          {sess?.started_at
                            ? `started ${fmtAgo(sess.started_at)}`
                            : tr("overview.noSession")}
                        </div>
                      </div>
                      <span
                        aria-hidden="true"
                        className={cn(
                          "grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-border-subtle bg-surface-2/50 text-muted-foreground transition-colors group-hover:border-border-accent-coral group-hover:bg-coral-soft group-hover:text-coral-text",
                          open && "border-border-accent-coral bg-coral-soft text-coral-text",
                        )}
                      >
                        <ChevronDown
                          className={cn(
                            "h-4 w-4 transition-transform duration-150",
                            open && "rotate-180",
                          )}
                        />
                      </span>
                    </>
                  )}
                </TargetActionMenu>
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
        <PanelHeader
          eyebrow="Recording"
          title={tr("overview.activeSessions")}
          action={
            <Link
              to="/targets"
              search={{ status: "live" }}
              className="text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              Live targets
            </Link>
          }
        />
        <div className="max-h-[420px] space-y-3 overflow-y-auto px-4 pb-5 pt-3 sm:px-5">
          {activeSessions.map((s) => {
            const t = targetById.get(s.target_id);
            const username = t?.username ?? "unknown";
            return (
              <TargetActionMenu
                key={s.id}
                targetId={s.target_id}
                username={username}
                displayName={t?.display_name}
                status={t?.status}
                align="end"
                triggerClassName="group panel-raised block w-full p-3.5 text-left transition-[border-color,background-color,transform] duration-150 hover:border-border-accent-coral hover:bg-surface-2/80 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-expanded:border-border-accent-coral aria-expanded:bg-surface-2/90"
              >
                {({ open }) => (
                  <>
                    <div className="flex items-center gap-2">
                      {t ? <PlatformDot platform={t.platform} /> : null}
                      <span className="min-w-0 flex-1 truncate text-sm font-medium transition-colors group-hover:text-primary">
                        @{t?.username ?? "—"}
                      </span>
                      <StatusPill status={s.status} />
                      <ChevronDown
                        className={cn(
                          "h-3.5 w-3.5 shrink-0 text-muted-foreground/75 transition-transform duration-150 group-hover:text-primary",
                          open && "rotate-180 text-primary",
                        )}
                        aria-hidden="true"
                      />
                    </div>
                    <div className="mt-2 flex items-baseline justify-between font-mono text-[11px] tabular-nums text-muted-foreground">
                      <span>{s.quality ?? "—"}</span>
                      <span>{s.started_at ? fmtAgo(s.started_at) : "—"}</span>
                    </div>
                  </>
                )}
              </TargetActionMenu>
            );
          })}
          {!initialLoading && activeSessions.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              {tr("overview.empty.sessions")}
            </div>
          ) : null}
        </div>
      </section>

      <OverviewEventStreamPanel />
    </div>
  );
});
