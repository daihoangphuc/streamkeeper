import { createFileRoute, Link } from "@tanstack/react-router";
import { Activity, ChevronRight, HardDrive, Pause, Play, Radio, Trash2, Film } from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { LiveBadge, PlatformDot, StatusPill } from "@/components/badges";
import { LoadError } from "@/components/load-error";
import { RecordingThumb } from "@/components/recording-thumb";
import { fmtAgo, fmtBytes, fmtDuration, fmtTime } from "@/lib/format";
import type { RecordingOut, SessionOut, TargetOut } from "@/lib/api-types";
import { recordingsRepository, sessionsRepository, targetsRepository } from "@/lib/repositories";
import { useAsyncData } from "@/hooks/use-async-data";
import { indexBy, storageKeyLabel } from "@/lib/recording-display";
import { Button } from "@/components/ui/button";
import { useLiveEvents } from "@/hooks/use-live-events";
import { ApiHealthChip } from "@/components/health-status";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Overview — StreamKeeper" },
      {
        name: "description",
        content: "Live signal, active recordings, and archive throughput at a glance.",
      },
      { property: "og:title", content: "Overview — StreamKeeper" },
      {
        property: "og:description",
        content: "Live signal, active recordings, and archive throughput at a glance.",
      },
    ],
  }),
  component: Overview,
});

const RECENT_LIMIT = 24;

type OverviewData = {
  targets: TargetOut[];
  sessions: SessionOut[];
  recordings: RecordingOut[];
  targetByRecording: Map<string, TargetOut>;
};

function Overview() {
  const {
    events: liveEvents,
    paused,
    liveOverrides,
    simulated,
    status: streamStatus,
    error: streamError,
    togglePaused,
    clear,
  } = useLiveEvents();

  const state = useAsyncData<OverviewData>(async () => {
    const targets = await targetsRepository.list();
    const recordings = await recordingsRepository.list({ limit: RECENT_LIMIT });

    // There is no "all sessions" endpoint — sessions are fetched per target,
    // limited to the live ones so the dashboard stays cheap.
    const liveTargets = targets.filter((t) => t.is_live).slice(0, 8);
    const sessionLists = await Promise.all(
      liveTargets.map((t) =>
        targetsRepository.listSessions(t.id, { limit: 5 }).catch(() => [] as SessionOut[]),
      ),
    );
    const sessions = sessionLists.flat();

    const parentSessions = await sessionsRepository.getMany([
      ...new Set(recordings.map((r) => r.session_id)),
    ]);
    const targetById = indexBy(targets, (t) => t.id);
    const sessionById = indexBy(parentSessions, (s) => s.id);
    const targetByRecording = new Map<string, TargetOut>();
    for (const r of recordings) {
      const session = sessionById.get(r.session_id);
      const target = session ? targetById.get(session.target_id) : undefined;
      if (target) targetByRecording.set(r.id, target);
    }

    return { targets, sessions, recordings, targetByRecording };
  }, []);

  const targets = state.data?.targets ?? [];
  const sessions = state.data?.sessions ?? [];
  const recordings = state.data?.recordings ?? [];
  const targetByRecording = state.data?.targetByRecording ?? new Map<string, TargetOut>();

  const liveTargets = targets.filter((t) => liveOverrides[t.id] ?? t.is_live);
  const activeSessions = sessions.filter((s) => s.status === "recording");
  const pageStorage = recordings.reduce((sum, r) => sum + (r.file_size_bytes ?? 0), 0);
  const pageDuration = recordings.reduce((sum, r) => sum + (r.duration_seconds ?? 0), 0);

  return (
    <>
      <Topbar
        title="Overview"
        subtitle={
          state.error
            ? "Không tải được dữ liệu"
            : "GET /api/v1/targets · /recordings · /targets/{id}/sessions"
        }
        actions={
          <>
            {/* Real GET /healthz round-trip, replacing the hardcoded "api · 24ms". */}
            <ApiHealthChip />
            <Button asChild size="sm">
              <Link to="/targets">
                <Radio className="h-3.5 w-3.5" /> Add target
              </Link>
            </Button>
          </>
        }
      />

      <div className="space-y-6 p-6">
        {state.error ? (
          <div className="panel">
            <LoadError error={state.error} onRetry={state.refetch} />
          </div>
        ) : null}

        {/* KPI row — every figure is derived from loaded DTOs, no invented metrics. */}
        <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Kpi
            icon={<Radio className="h-4 w-4" />}
            label="Live now"
            value={state.initialLoading ? "—" : String(liveTargets.length)}
            accent="live"
            note={`trên ${targets.length} targets`}
          />
          <Kpi
            icon={<Activity className="h-4 w-4" />}
            label="Recording"
            value={state.initialLoading ? "—" : String(activeSessions.length)}
            accent="record"
            note="sessions đang ghi"
          />
          <Kpi
            icon={<HardDrive className="h-4 w-4" />}
            label="Archive (trang này)"
            value={state.initialLoading ? "—" : fmtBytes(pageStorage)}
            accent="signal"
            note={`${recordings.length} bản ghi · ${fmtDuration(pageDuration)}`}
          />
          <Kpi
            icon={<Film className="h-4 w-4" />}
            label="Paused targets"
            value={
              state.initialLoading
                ? "—"
                : String(targets.filter((t) => t.status === "paused").length)
            }
            accent="success"
            note="status = paused"
          />
        </section>

        <div className="grid gap-6 lg:grid-cols-3">
          <section className="panel lg:col-span-2">
            <PanelHeader
              eyebrow="live"
              title="Broadcasting now"
              action={
                <Link to="/targets" className="text-xs text-muted-foreground hover:text-foreground">
                  All targets →
                </Link>
              }
            />
            {state.initialLoading ? (
              <div className="space-y-3 p-5">
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="h-14 animate-pulse rounded bg-surface-2" />
                ))}
              </div>
            ) : (
              <div className="divide-y divide-border">
                {liveTargets.map((t) => {
                  const sess = activeSessions.find((s) => s.target_id === t.id);
                  return (
                    <div key={t.id} className="flex items-center gap-4 px-5 py-3.5">
                      <div className="relative shrink-0">
                        <div className="grid h-10 w-10 place-items-center rounded-full bg-surface-2 font-mono text-[11px] uppercase text-muted-foreground">
                          {t.username.slice(0, 2)}
                        </div>
                        <span className="pulse-live absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-surface bg-live" />
                      </div>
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
                            : "chưa có session"}
                        </div>
                      </div>
                      {sess ? (
                        <div className="hidden text-right md:block">
                          <div className="font-mono text-sm text-record">{sess.quality ?? "—"}</div>
                          <div className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                            {sess.status}
                          </div>
                        </div>
                      ) : null}
                      <Link
                        to="/targets/$id"
                        params={{ id: t.id }}
                        className="grid h-8 w-8 place-items-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <ChevronRight className="h-4 w-4" />
                      </Link>
                    </div>
                  );
                })}
                {liveTargets.length === 0 && (
                  <div className="p-10 text-center text-sm text-muted-foreground">
                    No live signal right now.
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="panel">
            <PanelHeader
              eyebrow="sse · /api/v1/events/stream"
              title="Event stream"
              action={
                <div className="flex items-center gap-1.5">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${paused ? "bg-muted-foreground" : "pulse-live bg-live"}`}
                  />
                  <span className="mr-1 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                    {paused ? "paused" : "live"}
                  </span>
                  <button
                    onClick={togglePaused}
                    title={paused ? "Resume stream" : "Pause stream"}
                    className="grid h-6 w-6 place-items-center rounded border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    {paused ? (
                      <Play className="h-3 w-3 fill-current" />
                    ) : (
                      <Pause className="h-3 w-3" />
                    )}
                  </button>
                  <button
                    onClick={clear}
                    title="Clear"
                    className="grid h-6 w-6 place-items-center rounded border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              }
            />
            {simulated ? (
              <div className="border-b border-border bg-surface-2/40 px-5 py-2 font-mono text-[10px] text-muted-foreground">
                simulated feed — đang bật mock API
              </div>
            ) : streamError ? (
              <div className="border-b border-border bg-destructive/10 px-5 py-2 font-mono text-[10px] text-destructive">
                {streamError}
              </div>
            ) : (
              <div className="border-b border-border bg-surface-2/40 px-5 py-2 font-mono text-[10px] text-muted-foreground">
                SSE {streamStatus} — GET /api/v1/events/stream
              </div>
            )}
            <ol className="relative max-h-[420px] space-y-3 overflow-y-auto px-5 pb-5 pt-3">
              <span className="absolute bottom-3 left-[26px] top-4 w-px bg-border" aria-hidden />
              {liveEvents.slice(0, 20).map((e) => (
                <li key={e.id} className="relative flex gap-3">
                  <span className="mt-1 grid h-3 w-3 shrink-0 place-items-center rounded-full border border-border bg-surface">
                    <span className={`h-1.5 w-1.5 rounded-full ${eventColor(e.type)}`} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                        {fmtTime(e.at)}
                      </span>
                      <span className="font-mono text-[10px] text-primary">{e.type}</span>
                    </div>
                    <div className="mt-0.5 truncate text-xs">
                      {e.target && <span className="font-medium">@{e.target.username}</span>}
                      {e.target && <span className="text-muted-foreground"> · </span>}
                      <span className="text-muted-foreground">{e.message}</span>
                    </div>
                  </div>
                </li>
              ))}
              {liveEvents.length === 0 && (
                <li className="py-10 text-center text-xs text-muted-foreground">
                  Chưa có sự kiện nào.
                </li>
              )}
            </ol>
          </section>
        </div>

        <div className="grid gap-6 lg:grid-cols-3">
          {/* The old 14-day throughput chart came from invented data — no endpoint
              provides it. This breakdown is derived from the loaded recordings. */}
          <section className="panel lg:col-span-2">
            <PanelHeader
              eyebrow="derived"
              title={`Dung lượng theo target (${recordings.length} bản ghi gần nhất)`}
            />
            <div className="space-y-3 p-5">
              {state.initialLoading ? (
                Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="h-8 animate-pulse rounded bg-surface-2" />
                ))
              ) : (
                <ByTarget recordings={recordings} targetByRecording={targetByRecording} />
              )}
            </div>
          </section>

          <section className="panel">
            <PanelHeader eyebrow="rec" title="Active sessions" />
            <div className="space-y-3 px-5 pb-5 pt-3">
              {activeSessions.map((s) => {
                const t = targets.find((x) => x.id === s.target_id);
                return (
                  <div key={s.id} className="panel-raised p-3">
                    <div className="flex items-center gap-2">
                      {t ? <PlatformDot platform={t.platform} /> : null}
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        @{t?.username ?? "—"}
                      </span>
                      <StatusPill status={s.status} />
                    </div>
                    <div className="mt-2 flex items-baseline justify-between font-mono text-[11px] text-muted-foreground">
                      <span>{s.quality ?? "—"}</span>
                      <span>{s.started_at ? fmtAgo(s.started_at) : "—"}</span>
                    </div>
                  </div>
                );
              })}
              {!state.initialLoading && activeSessions.length === 0 && (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  No active sessions.
                </div>
              )}
            </div>
          </section>
        </div>

        <section className="panel">
          <PanelHeader
            eyebrow="archive"
            title="Latest recordings"
            action={
              <Link
                to="/recordings"
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                Full library →
              </Link>
            }
          />
          <div className="grid grid-cols-1 gap-3 p-5 sm:grid-cols-2 lg:grid-cols-4">
            {recordings.slice(0, 4).map((r) => {
              const t = targetByRecording.get(r.id) ?? null;
              return (
                <Link
                  key={r.id}
                  to="/recordings/$id"
                  params={{ id: r.id }}
                  className="group panel-raised overflow-hidden"
                >
                  <div className="scanline relative aspect-video overflow-hidden bg-black">
                    <div className="h-full w-full transition group-hover:scale-105">
                      <RecordingThumb recordingId={r.id} thumbnailKey={r.thumbnail_key} />
                    </div>
                    <div className="absolute inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-black/80 to-transparent px-2 py-1.5 font-mono text-[10px]">
                      <span className="uppercase text-primary">{r.format}</span>
                      <span className="text-white">{fmtDuration(r.duration_seconds)}</span>
                    </div>
                  </div>
                  <div className="p-3">
                    <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                      {t ? <PlatformDot platform={t.platform} /> : null}
                      <span className="truncate">{t ? `@${t.username}` : "—"}</span>
                    </div>
                    <div className="mt-1 line-clamp-1 text-sm font-medium">
                      {storageKeyLabel(r.storage_key)}
                    </div>
                    <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                      <span>{fmtBytes(r.file_size_bytes)}</span>
                      <span>{fmtAgo(r.created_at)}</span>
                    </div>
                  </div>
                </Link>
              );
            })}
            {!state.initialLoading && recordings.length === 0 && (
              <div className="col-span-full py-8 text-center text-xs text-muted-foreground">
                Chưa có bản ghi nào.
              </div>
            )}
          </div>
        </section>
      </div>
    </>
  );
}

function ByTarget({
  recordings,
  targetByRecording,
}: {
  recordings: RecordingOut[];
  targetByRecording: Map<string, TargetOut>;
}) {
  const totals = new Map<string, number>();
  for (const r of recordings) {
    const key = targetByRecording.get(r.id)?.username ?? "không xác định";
    totals.set(key, (totals.get(key) ?? 0) + (r.file_size_bytes ?? 0));
  }
  const rows = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const max = Math.max(1, ...rows.map(([, v]) => v));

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

function Kpi({
  icon,
  label,
  value,
  note,
  accent,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  note: string;
  accent: "live" | "record" | "signal" | "success";
}) {
  const accentMap = {
    live: "text-live",
    record: "text-record",
    signal: "text-signal",
    success: "text-success",
  } as const;
  return (
    <div className="panel relative overflow-hidden p-4">
      <div className="flex items-center justify-between">
        <span className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          {label}
        </span>
        <span
          className={`grid h-7 w-7 place-items-center rounded-md bg-surface-2 ${accentMap[accent]}`}
        >
          {icon}
        </span>
      </div>
      <div className="mt-2 flex items-baseline gap-1">
        <span className="text-3xl font-bold tabular-nums tracking-tight">{value}</span>
      </div>
      <div className="mt-1 text-[11px] text-muted-foreground">{note}</div>
    </div>
  );
}

function PanelHeader({
  eyebrow,
  title,
  action,
}: {
  eyebrow: string;
  title: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between border-b border-border px-5 py-3">
      <div>
        <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          {eyebrow}
        </div>
        <div className="text-sm font-semibold">{title}</div>
      </div>
      {action}
    </div>
  );
}

function eventColor(type: string) {
  if (type.includes("failed")) return "bg-destructive";
  if (type.includes("completed")) return "bg-success";
  if (type.includes("started") || type.includes("live")) return "bg-live";
  if (type.includes("webhook")) return "bg-signal";
  return "bg-muted-foreground";
}
