import { createFileRoute, Link } from "@tanstack/react-router";
import { Activity, Film, HardDrive, Radio } from "lucide-react";
import { useMemo } from "react";

import { Topbar } from "@/components/app-shell";
import { ApiHealthChip } from "@/components/health-status";
import { LandingPage } from "@/components/landing-page";
import { LoadError } from "@/components/load-error";
import { ArchiveTrend, TREND_DAYS, TrendLegend } from "@/components/overview/archive-trend";
import { ByTarget } from "@/components/overview/by-target";
import { Kpi, PanelHeader } from "@/components/overview/kpi";
import { OverviewLatestRecordings } from "@/components/overview/overview-latest-recordings";
import { OverviewLivePanels } from "@/components/overview/overview-live-panels";
import { Button } from "@/components/ui/button";
import { useLiveEvents } from "@/hooks/use-live-events";
import { api } from "@/lib/api-client";
import type { ArchiveStorageOut, RecordingOut, SessionOut, TargetOut } from "@/lib/api-types";
import { fmtBytes, fmtDuration } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { usePublicAuthState } from "@/lib/use-public-auth";
import { getGlobalQueryClient, qk, useRepoQuery } from "@/lib/queries";
import { indexBy } from "@/lib/recording-display";
import { recordingsRepository, sessionsRepository, targetsRepository } from "@/lib/repositories";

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
  component: HomePage,
});

function HomePage() {
  const isAuthenticated = usePublicAuthState();
  if (!isAuthenticated) {
    return <LandingPage />;
  }
  return <Overview />;
}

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
            tz_offsets_minutes: viewerDayOffsets(TREND_DAYS),
          },
        })
        .then((res) => res.data)
        .catch(() => null),
    ]);

    if (qc && (!cachedTargets || cachedTargets.length === 0)) {
      qc.setQueryData(qk.targets(), targets);
    }

    const knownSessionMap = new Map(recentSessions.map((s) => [s.id, s]));
    const missingSessionIds = [
      ...new Set(recordings.map((r) => r.session_id).filter((id) => !knownSessionMap.has(id))),
    ];

    if (missingSessionIds.length > 0) {
      const extraSessions = await sessionsRepository.getMany(missingSessionIds.slice(0, 50));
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
    const nextTargets = state.data?.targets ?? [];
    const nextSessions = state.data?.sessions ?? [];
    const nextRecordings = state.data?.recordings ?? [];
    const nextStorageStats = state.data?.storageStats ?? null;
    const nextTargetByRecording = state.data?.targetByRecording ?? new Map<string, TargetOut>();
    const nextLiveTargets = nextTargets.filter((t) => liveOverrides[t.id] ?? t.is_live);
    const nextActiveSessions = nextSessions.filter(
      (s) => s.status === "recording" || s.status === "pending" || s.status === "claimed",
    );
    const nextLiveCount = state.data?.liveCount ?? nextLiveTargets.length;
    const nextRecordingCount =
      state.data?.recordingCount ??
      nextActiveSessions.filter((s) => s.status === "recording").length;
    const nextPausedCount = nextTargets.filter((t) => t.status === "paused").length;
    const nextSessionByTarget = indexBy(nextActiveSessions, (s) => s.target_id);
    const nextTargetById = indexBy(nextTargets, (t) => t.id);
    return {
      targets: nextTargets,
      recordings: nextRecordings,
      storageStats: nextStorageStats,
      targetByRecording: nextTargetByRecording,
      liveTargets: nextLiveTargets,
      activeSessions: nextActiveSessions,
      liveCount: nextLiveCount,
      recordingCount: nextRecordingCount,
      pausedCount: nextPausedCount,
      sessionByTarget: nextSessionByTarget,
      targetById: nextTargetById,
    };
  }, [state.data, liveOverrides]);

  return (
    <>
      <Topbar
        title={tr("app.overview")}
        subtitle={state.error ? tr("common.error") : tr("overview.subtitle")}
        actions={
          <>
            <ApiHealthChip />
            <Button asChild size="sm">
              <Link to="/targets">
                <Radio className="h-3.5 w-3.5" aria-hidden="true" /> {tr("overview.addTarget")}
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

        <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Kpi
            icon={<Radio className="h-4 w-4" aria-hidden="true" />}
            label={tr("overview.liveNow")}
            value={state.initialLoading ? "—" : String(liveCount)}
            accent="live"
            note={tr("overview.liveNow.note").replace("{n}", String(targets.length))}
            hint={tr("overview.liveNow.hint")}
          />
          <Kpi
            icon={<Activity className="h-4 w-4" aria-hidden="true" />}
            label={tr("overview.recording")}
            value={state.initialLoading ? "—" : String(recordingCount)}
            accent="record"
            note={tr("overview.recording.note")
              .replace("{n}", String(targets.length))
              .replace("{l}", String(liveCount))}
            hint={tr("overview.recording.hint")}
          />
          <Kpi
            icon={<HardDrive className="h-4 w-4" aria-hidden="true" />}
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
            icon={<Film className="h-4 w-4" aria-hidden="true" />}
            label={tr("overview.pausedTargets")}
            value={state.initialLoading ? "—" : String(pausedCount)}
            accent="success"
            note={tr("overview.pausedTargets.note")}
          />
        </section>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <section className="panel lg:col-span-2">
            <PanelHeader
              eyebrow={`${TREND_DAYS} ngày`}
              title={tr("overview.trend.title")}
              action={<TrendLegend />}
            />
            <div className="p-4 sm:p-5">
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
            <div className="space-y-3 p-4 sm:p-5">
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

        <OverviewLivePanels
          initialLoading={state.initialLoading}
          liveTargets={liveTargets}
          sessionByTarget={sessionByTarget}
          activeSessions={activeSessions}
          targetById={targetById}
          liveEvents={liveEvents}
          paused={paused}
          streamStatus={streamStatus}
          streamError={streamError}
          onTogglePaused={togglePaused}
          onClearEvents={clear}
        />

        <OverviewLatestRecordings
          initialLoading={state.initialLoading}
          recordings={recordings}
          targetByRecording={targetByRecording}
        />
      </div>
    </>
  );
}
