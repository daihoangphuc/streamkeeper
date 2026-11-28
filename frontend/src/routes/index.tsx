import { useMemo } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Activity, ChevronRight, HardDrive, Pause, Play, Radio, Trash2, Film } from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { LiveBadge, PlatformDot, StatusPill } from "@/components/badges";
import { LoadError } from "@/components/load-error";
import { RecordingThumb } from "@/components/recording-thumb";
import { TargetAvatar } from "@/components/target-avatar";
import { fmtAgo, fmtBytes, fmtDuration, fmtTime } from "@/lib/format";
import type { ArchiveStorageOut, RecordingOut, SessionOut, TargetOut } from "@/lib/api-types";
import { api } from "@/lib/api-client";
import { recordingsRepository, sessionsRepository, targetsRepository } from "@/lib/repositories";
import { getGlobalQueryClient, qk, useRepoQuery } from "@/lib/queries";
import { useT } from "@/lib/i18n";
import { indexBy, storageKeyLabel } from "@/lib/recording-display";
import { Button } from "@/components/ui/button";
import { ArchiveTrend, TREND_DAYS, TrendLegend } from "@/components/overview/archive-trend";
import { ByTarget } from "@/components/overview/by-target";
import { Kpi, PanelHeader, eventColor } from "@/components/overview/kpi";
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

/** Số bản ghi cho các panel "gần nhất" — KHÔNG dùng cho KPI lưu trữ. */
const OVERVIEW_RECORDINGS_LIMIT = 50;

/** JS getTimezoneOffset() tại mỗi local midnight: ngày cũ nhất → ngày mai. */
function viewerDayOffsets(days: number): number[] {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const offsets: number[] = [];
  for (let i = days - 1; i >= -1; i -= 1) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    offsets.push(d.getTimezoneOffset());
  }
  return offsets;
}

type OverviewData = {
  targets: TargetOut[];
  sessions: SessionOut[];
  recordings: RecordingOut[];
  storageStats: ArchiveStorageOut | null;
  liveCount: number;
  recordingCount: number;
  targetByRecording: Map<string, TargetOut>;
};

function Overview() {
  const tr = useT();
  const {
    events: liveEvents,
    paused,
    liveOverrides,
    status: streamStatus,
    error: streamError,
    togglePaused,
    clear,
  } = useLiveEvents();

  const state = useRepoQuery<OverviewData>(qk.overview(OVERVIEW_RECORDINGS_LIMIT), async () => {
    const qc = getGlobalQueryClient();
    const cachedTargets = qc?.getQueryData<TargetOut[]>(qk.targets());

    // 5 request song song, tan dung targets cache neu da co san.
    // storageStats là nguồn duy nhất cho cả KPI lưu trữ lẫn biểu đồ 14 ngày:
    // backend tự SUM/GROUP BY cùng scope nên không cắt trang hay lệch phạm vi.
    // KPI là tổng mọi lúc; biểu đồ là riêng 14 ngày (nhãn của từng panel nói rõ).
    const [targets, recordings, recentSessions, snapshot, storageStats] = await Promise.all([
      cachedTargets && cachedTargets.length > 0
        ? Promise.resolve(cachedTargets)
        : targetsRepository.list(),
      recordingsRepository.list({ limit: OVERVIEW_RECORDINGS_LIMIT }),
      api
        .get<SessionOut[]>("/api/v1/sessions", { query: { limit: 50 } })
        .then((res) => res.data)
        .catch(() => [] as SessionOut[]),
      api
        .get<{ live_count: number; recording_count: number }>("/api/v1/overview/snapshot")
        .then((res) => res.data),
      api
        .get<ArchiveStorageOut>("/api/v1/overview/storage", {
          query: {
            days: TREND_DAYS,
            // Một offset cho mỗi local midnight, theo thứ tự cũ → mới (+ ngày mai).
            tz_offsets_minutes: viewerDayOffsets(TREND_DAYS),
          },
        })
        .then((res) => res.data)
        // Panel thống kê được phép hỏng riêng — không kéo cả Overview xuống.
        .catch(() => null),
    ]);

    // Luu targets vao cache dung key qk.targets() de khi user click sang tab Targets la co ngay lap tuc 0ms
    if (qc && (!cachedTargets || cachedTargets.length === 0)) {
      qc.setQueryData(qk.targets(), targets);
    }

    // Kiem tra neu co session nao cua recordings con thieu trong recentSessions thi bo sung
    const knownSessionMap = new Map(recentSessions.map((s) => [s.id, s]));
    const missingSessionIds = [
      ...new Set(recordings.map((r) => r.session_id).filter((id) => !knownSessionMap.has(id))),
    ];

    let extraSessions: SessionOut[] = [];
    if (missingSessionIds.length > 0) {
      extraSessions = await sessionsRepository.getMany(missingSessionIds.slice(0, 50));
      for (const s of extraSessions) {
        knownSessionMap.set(s.id, s);
      }
    }

    const sessions = Array.from(knownSessionMap.values());
    const targetById = indexBy(targets, (t) => t.id);
    const targetByRecording = new Map<string, TargetOut>();
    for (const r of recordings) {
      const session = knownSessionMap.get(r.session_id);
      const target = session ? targetById.get(session.target_id) : undefined;
      if (target) targetByRecording.set(r.id, target);
    }

    return {
      targets,
      sessions,
      recordings,
      storageStats,
      targetByRecording,
      liveCount: snapshot.live_count,
      recordingCount: snapshot.recording_count,
    };
  });

  // Derived view data is pure and depends only on stable inputs. The Overview
  // re-renders on every SSE frame (liveOverrides), so compute once per change.
  // Lookup maps replace repeated Array.find() scans inside the row renders below.
  const {
    targets,
    recordings,
    storageStats,
    targetByRecording,
    liveTargets,
    activeSessions,
    liveCount,
    recordingCount,
    pausedCount,
    sessionByTarget,
    targetById,
  } = useMemo(() => {
    const targets = state.data?.targets ?? [];
    const sessions = state.data?.sessions ?? [];
    const recordings = state.data?.recordings ?? [];
    const storageStats = state.data?.storageStats ?? null;
    const targetByRecording = state.data?.targetByRecording ?? new Map<string, TargetOut>();
    const liveTargets = targets.filter((t) => liveOverrides[t.id] ?? t.is_live);
    // activeSessions bao gom ca pending/claimed/recording — dong bo voi backend
    // _LIVE_DISPLAY_STATES de panel "Dang phat song" tim duoc session cho moi
    // live target (tranh hien "chua co session" khi session dang pending/claimed).
    const activeSessions = sessions.filter(
      (s) => s.status === "recording" || s.status === "pending" || s.status === "claimed",
    );
    // recordingSessions chi dem session thuc su co ffmpeg dang ghi — dung cho KPI
    // "Dang ghi" de khop voi so slot tren trang /nodes.
    const liveCount = state.data?.liveCount ?? liveTargets.length;
    const recordingCount =
      state.data?.recordingCount ?? activeSessions.filter((s) => s.status === "recording").length;
    const pausedCount = targets.filter((t) => t.status === "paused").length;
    // Ids are unique in the DB, so indexBy() keeps the same result as find().
    const sessionByTarget = indexBy(activeSessions, (s) => s.target_id);
    const targetById = indexBy(targets, (t) => t.id);
    return {
      targets,
      recordings,
      storageStats,
      targetByRecording,
      liveTargets,
      activeSessions,
      liveCount,
      recordingCount,
      pausedCount,
      sessionByTarget,
      targetById,
    };
  }, [state.data, liveOverrides]);

  return (
    <>
      <Topbar
        title={tr("app.overview")}
        subtitle={state.error ? tr("common.error") : tr("overview.subtitle")}
        actions={
          <>
            {/* Real GET /healthz round-trip, replacing the hardcoded "api · 24ms". */}
            <ApiHealthChip />
            <Button asChild size="sm">
              <Link to="/targets">
                <Radio className="h-3.5 w-3.5" /> {tr("overview.addTarget")}
              </Link>
            </Button>
          </>
        }
      />

      <div className="page-container">
        {state.error ? (
          <div className="panel">
            <LoadError error={state.error} onRetry={state.refetch} />
          </div>
        ) : null}

        {/* KPI row — every figure is derived from loaded DTOs, no invented metrics. */}
        <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Kpi
            icon={<Radio className="h-4 w-4" />}
            label={tr("overview.liveNow")}
            value={state.initialLoading ? "—" : String(liveCount)}
            accent="live"
            note={tr("overview.liveNow.note").replace("{n}", String(targets.length))}
            hint={tr("overview.liveNow.hint")}
          />
          <Kpi
            icon={<Activity className="h-4 w-4" />}
            label={tr("overview.recording")}
            value={state.initialLoading ? "—" : String(recordingCount)}
            accent="record"
            note={tr("overview.recording.note")
              .replace("{n}", String(targets.length))
              .replace("{l}", String(liveCount))}
            hint={tr("overview.recording.hint")}
          />
          <Kpi
            icon={<HardDrive className="h-4 w-4" />}
            label={tr("overview.archive")}
            value={
              state.initialLoading || !storageStats ? "—" : fmtBytes(storageStats.storage_bytes)
            }
            accent="signal"
            note={
              !storageStats
                ? tr("overview.trend.unavailable")
                : tr("overview.archiveNote")
                    .replace("{n}", String(storageStats.storage_count))
                    .replace("{d}", fmtDuration(storageStats.storage_duration_seconds))
            }
            hint={tr("overview.archive.hint")}
          />
          <Kpi
            icon={<Film className="h-4 w-4" />}
            label={tr("overview.pausedTargets")}
            value={state.initialLoading ? "—" : String(pausedCount)}
            accent="success"
            note={tr("overview.pausedTargets.note")}
          />
        </section>

        {/* Hàng 2: biểu đồ nhịp lưu trữ theo ngày + phân bổ theo target.
            Biểu đồ dùng bucket từ /api/v1/overview/storage (không cắt trang, không
            lệch phạm vi với KPI). Panel target vẫn là 50 bản ghi gần nhất — tiêu đề
            nói rõ "gần nhất". grid-cols-1 tường minh: nếu thiếu, cột implicit của
            grid lấy max-content (nhãn ngày) làm tràn mobile. */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <section className="panel lg:col-span-2">
            <PanelHeader
              eyebrow={`${TREND_DAYS} ngày`}
              title={tr("overview.trend.title")}
              action={<TrendLegend />}
            />
            <div className="p-5">
              {state.initialLoading ? (
                <div className="h-56 animate-pulse rounded bg-surface-2" />
              ) : !storageStats ? (
                <div className="py-12 text-center text-xs text-muted-foreground">
                  {tr("overview.trend.unavailable")}
                </div>
              ) : (
                <ArchiveTrend days={storageStats.days} />
              )}
            </div>
          </section>

          <section className="panel">
            <PanelHeader
              eyebrow="Computed"
              title={tr("overview.trend.byTarget").replace("{n}", String(recordings.length))}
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
        </div>

        {/* Hàng 3: ba cột đều nhau. */}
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
            {state.initialLoading ? (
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
                    <div key={t.id} className="flex items-center gap-3 px-5 py-3.5">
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
                        className="touch-expand grid h-8 w-8 shrink-0 place-items-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <ChevronRight className="h-4 w-4" />
                      </Link>
                    </div>
                  );
                })}
                {liveTargets.length === 0 && (
                  <div className="p-10 text-center text-sm text-muted-foreground">
                    {tr("overview.empty.live")}
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="panel">
            <PanelHeader eyebrow="Recording" title={tr("overview.activeSessions")} />
            <div className="max-h-[420px] space-y-3 overflow-y-auto px-5 pb-5 pt-3">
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
                    <div className="mt-2 flex items-baseline justify-between font-mono text-[11px] text-muted-foreground">
                      <span>{s.quality ?? "—"}</span>
                      <span>{s.started_at ? fmtAgo(s.started_at) : "—"}</span>
                    </div>
                  </div>
                );
              })}
              {!state.initialLoading && activeSessions.length === 0 && (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  {tr("overview.empty.sessions")}
                </div>
              )}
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
                  />
                  <span className="mr-1 data-label">{paused ? "paused" : "live"}</span>
                  <button
                    onClick={togglePaused}
                    title={paused ? "Resume stream" : "Pause stream"}
                    className="touch-expand grid h-6 w-6 place-items-center rounded border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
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
                    className="touch-expand grid h-6 w-6 place-items-center rounded border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              }
            />
            {streamError ? (
              <div className="border-b border-border bg-destructive/10 px-5 py-2 font-mono text-[10px] text-destructive">
                {streamError}
              </div>
            ) : (
              <div className="border-b border-border bg-surface-2/40 px-5 py-2 font-mono text-[10px] text-muted-foreground">
                {tr("overview.streamLive").replace("{status}", streamStatus)}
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
                      <span className="data-label">{fmtTime(e.at)}</span>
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
                  {tr("overview.empty.events")}
                </li>
              )}
            </ol>
          </section>
        </div>

        <section className="panel">
          <PanelHeader
            eyebrow="Archive"
            title={tr("overview.latestRecordings")}
            action={
              <Link
                to="/recordings"
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                Full library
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
                      <RecordingThumb
                        recordingId={r.id}
                        thumbnailKey={r.thumbnail_key}
                        thumbnailUrl={r.thumbnail_url}
                      />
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
                {tr("overview.empty.recordings")}
              </div>
            )}
          </div>
        </section>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ *
 * Biểu đồ "Nhịp lưu trữ theo ngày"
 *
 * Dữ liệu lấy từ GET /api/v1/overview/storage — backend SUM/GROUP BY trên
 * cùng scope với danh sách recordings, không bị cắt ở 1600 bản ghi.
 * KPI = tổng mọi lúc; biểu đồ = 14 ngày gần đây. Cột = dung lượng/ngày, đường gấp khúc =
 * số bản ghi/ngày (trục phụ), vẽ bằng SVG thuần để không thêm dependency.
 * ------------------------------------------------------------------ */
