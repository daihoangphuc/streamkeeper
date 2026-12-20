import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  Eye,
  Loader2,
  Pause,
  Play,
  ShieldCheck,
  Square,
  Star,
  Trash2,
  User as UserIcon,
} from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { LiveBadge, PlatformDot, StatusPill } from "@/components/badges";
import { lazyToast as toast } from "@/lib/lazy-toast";
import { InlineApiError, LoadError } from "@/components/load-error";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { RecordingThumb } from "@/components/recording-thumb";
import { fmtAgo, fmtBytes, fmtDuration, fmtTime } from "@/lib/format";
import { describeApiError } from "@/lib/api-client";
import type { RecordingOut, SessionOut } from "@/lib/api-types";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { invalidateLiveQueries, qk, useRepoQuery } from "@/lib/queries";
import { patchTargetInCache, removeTargetsFromCache } from "@/lib/live-cache-patch";
import { computeTotalPages } from "@/lib/pagination";
import { recordingsRepository } from "@/lib/repositories/recordings";
import { targetsRepository } from "@/lib/repositories/targets";
import { useIsLive, useUploadProgress } from "@/hooks/use-live-events";
import { TargetAvatar } from "@/components/target-avatar";
import { UploadProgressBar } from "@/components/upload-progress";
import { formatRecordingTitle } from "@/lib/recording-display";
import { Button } from "@/components/ui/button";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { useLang, useT } from "@/lib/i18n";
import { useCurrentUser } from "@/lib/use-current-user";

type TargetDetailSearch = {
  inspectUser?: string;
  inspectEmail?: string;
  preview?: "user";
  page?: number;
};

const TARGET_REC_PAGE_SIZE = 24;

export const Route = createFileRoute("/targets/$id")({
  validateSearch: (search: Record<string, unknown>): TargetDetailSearch => {
    const out: TargetDetailSearch = {};
    if (typeof search.inspectUser === "string" && search.inspectUser.trim()) {
      out.inspectUser = search.inspectUser.trim();
    }
    if (typeof search.inspectEmail === "string" && search.inspectEmail.trim()) {
      out.inspectEmail = search.inspectEmail.trim();
    }
    if (search.preview === "user") {
      out.preview = "user";
    }
    const p = Number(search.page);
    if (Number.isInteger(p) && p > 1) {
      out.page = p;
    }
    return out;
  },
  head: () => ({
    meta: [{ title: "Target — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: TargetDetailPage,
});

function LiveElapsed({ startedAt }: { startedAt: string | null | undefined }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!startedAt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);

  if (!startedAt) return <>—</>;
  const secs = Math.max(0, (nowMs - new Date(startedAt).getTime()) / 1000);
  return <>{fmtDuration(secs)}</>;
}

function TargetDetailPage() {
  const tr = useT();
  const lang = useLang();
  const { isAdmin } = useCurrentUser();
  const { id } = Route.useParams();
  const routeSearch = Route.useSearch();
  const routeNavigate = Route.useNavigate();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const inspectUserId = isAdmin ? (routeSearch.inspectUser ?? null) : null;
  const inspectEmail = isAdmin ? (routeSearch.inspectEmail ?? null) : null;
  const isUserPreview = Boolean(inspectUserId && routeSearch.preview === "user");
  const showAdminUi = isAdmin && !isUserPreview;
  const recPage = routeSearch.page ?? 1;
  const recOffset = (recPage - 1) * TARGET_REC_PAGE_SIZE;

  const targetState = useRepoQuery(qk.target(id, inspectUserId ?? undefined), () =>
    targetsRepository.get(id, inspectUserId ? { userId: inspectUserId } : undefined),
  );
  const sessionsQuery = useQuery<SessionOut[], Error>({
    queryKey: qk.targetSessions(id, 50),
    queryFn: () => targetsRepository.listSessions(id, { limit: 50 }),
    enabled: showAdminUi,
    staleTime: 30000,
    gcTime: 600000,
    refetchOnWindowFocus: false,
  });
  const sessionsState = {
    data: sessionsQuery.data ?? null,
    error: sessionsQuery.error ?? null,
    loading: sessionsQuery.isFetching,
    initialLoading: sessionsQuery.isPending && sessionsQuery.data === undefined,
    refetch: () => void sessionsQuery.refetch(),
  };
  const recordingsQuery = useQuery<
    { rows: RecordingOut[]; hasMore: boolean; total: number | null },
    Error
  >({
    queryKey: qk.targetRecordingsPage(id, {
      limit: TARGET_REC_PAGE_SIZE,
      offset: recOffset,
      user_id: inspectUserId ?? undefined,
    }),
    queryFn: () =>
      recordingsRepository.listPage({
        target_id: id,
        limit: TARGET_REC_PAGE_SIZE,
        offset: recOffset,
        user_id: inspectUserId ?? undefined,
      }),
    placeholderData: keepPreviousData,
    staleTime: 30000,
    gcTime: 600000,
    refetchOnWindowFocus: false,
  });
  const recordingsState = {
    data: recordingsQuery.data?.rows ?? null,
    error: recordingsQuery.error ?? null,
    loading: recordingsQuery.isFetching,
    isPlaceholderData: recordingsQuery.isPlaceholderData,
    initialLoading: recordingsQuery.isPending && recordingsQuery.data === undefined,
    refetch: () => void recordingsQuery.refetch(),
  };

  const target = targetState.data;
  const sessions = sessionsState.data ?? [];
  const recordings = recordingsState.data ?? [];
  const recordingsHasMore = Boolean(recordingsQuery.data?.hasMore);
  const recordingsTotal = recordingsQuery.data?.total ?? null;

  const handleRecPageChange = useCallback(
    (nextPage: number) => {
      const safe = Math.max(1, Math.floor(nextPage));
      void routeNavigate({
        search: {
          ...(inspectUserId ? { inspectUser: inspectUserId } : {}),
          ...(inspectEmail ? { inspectEmail } : {}),
          ...(isUserPreview ? { preview: "user" as const } : {}),
          ...(safe > 1 ? { page: safe } : {}),
        },
        replace: true,
        resetScroll: false,
      });
    },
    [routeNavigate, inspectUserId, inspectEmail, isUserPreview],
  );

  // Snap back to last valid page if URL requested a page past the end.
  useEffect(() => {
    if (
      recordingsQuery.isPlaceholderData ||
      recordingsTotal === null ||
      recordings.length > 0 ||
      recPage <= 1
    ) {
      return;
    }
    const maxPages = computeTotalPages(recordingsTotal, TARGET_REC_PAGE_SIZE) ?? 1;
    if (maxPages < recPage) {
      handleRecPageChange(maxPages);
    }
  }, [
    recordingsQuery.isPlaceholderData,
    recordingsTotal,
    recordings.length,
    recPage,
    handleRecPageChange,
  ]);
  const liveSession =
    sessions.find(
      (s) =>
        s.status === "recording" ||
        s.status === "stopping" ||
        s.status === "claimed" ||
        s.status === "pending" ||
        s.status === "finalizing",
    ) ?? null;

  // Hook must run unconditionally, before any early return below.
  const liveOverride = useIsLive({ id, is_live: target?.is_live ?? false });
  // Cloud Archive upload progress after clicking Stop (SSE session.upload_progress).
  const upload = useUploadProgress(id);
  const [busy, setBusy] = useState<"toggle" | "stop" | "delete" | "favorite" | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmStopOpen, setConfirmStopOpen] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);

  async function toggleFavorite() {
    if (!target) return;
    const prevFavorite = Boolean(target.is_favorite);
    const nextFavorite = !prevFavorite;
    setBusy("favorite");
    setActionError(null);
    patchTargetInCache(queryClient, target.id, { is_favorite: nextFavorite });
    try {
      const updated = await targetsRepository.update(target.id, { is_favorite: nextFavorite });
      patchTargetInCache(queryClient, target.id, updated);
    } catch (err) {
      patchTargetInCache(queryClient, target.id, { is_favorite: prevFavorite });
      setActionError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
    } finally {
      setBusy(null);
    }
  }

  async function run(kind: "toggle" | "stop" | "delete") {
    if (!target) return;
    setBusy(kind);
    setActionError(null);
    try {
      if (kind === "toggle") {
        const nextEnabled = target.status === "paused";
        const prevStatus = target.status;
        patchTargetInCache(queryClient, target.id, {
          status: nextEnabled ? "active" : "paused",
        });
        try {
          const updated = await targetsRepository.update(target.id, { enabled: nextEnabled });
          patchTargetInCache(queryClient, target.id, updated);
        } catch (err) {
          patchTargetInCache(queryClient, target.id, { status: prevStatus });
          throw err;
        }
      } else if (kind === "stop") {
        await targetsRepository.stop(target.id);
        setConfirmStopOpen(false);
        sessionsState.refetch();
      } else {
        const result = await targetsRepository.remove(target.id);
        removeTargetsFromCache(queryClient, [target.id]);
        invalidateLiveQueries(["overview-live", "overview-storage", "overview-recordings"]);
        if (isAdmin) {
          toast.success(tr("target.deletedToast").replace("{username}", target.username), {
            description: tr("target.deletedToastDesc")
              .replace("{sessions}", String(result.stopped_sessions?.length ?? 0))
              .replace("{recordings}", String(result.deleting_recordings?.length ?? 0)),
          });
        } else {
          toast.success(tr("targets.removedChannelToast", { username: target.username }));
        }
        setConfirmOpen(false);
        void navigate({ to: "/targets" });
        return;
      }
    } catch (err) {
      setActionError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
    } finally {
      setBusy(null);
    }
  }

  if (targetState.initialLoading) {
    return (
      <>
        <Topbar
          title={isAdmin ? tr("page.target.title") : tr("target.channelTitle")}
          subtitle={tr("page.target.loading")}
        />
        <div className="page-container">
          <Link
            to="/targets"
            className="touch-44 inline-flex min-h-[44px] items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground sm:min-h-7"
          >
            <ArrowLeft className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />{" "}
            {isAdmin ? tr("page.target.all") : tr("target.allChannels")}
          </Link>
          <div className="panel sk-shimmer h-32 bg-surface-2/40" />
          <div className="panel sk-shimmer h-64 bg-surface-2/40" />
        </div>
      </>
    );
  }

  if (targetState.error || !target) {
    return (
      <>
        <Topbar
          title={isAdmin ? tr("page.target.title") : tr("target.channelTitle")}
          subtitle={isAdmin ? tr("target.infoSubtitle") : tr("target.channelInfoSubtitle")}
        />
        <div className="page-container">
          <Link
            to="/targets"
            className="touch-44 inline-flex min-h-[44px] items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground sm:min-h-7"
          >
            <ArrowLeft className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />{" "}
            {isAdmin ? tr("page.target.all") : tr("target.allChannels")}
          </Link>
          <div className="panel">
            <LoadError error={targetState.error} onRetry={targetState.refetch} />
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={
          isAdmin
            ? tr("page.target.deleteTitle").replace("{username}", target.username)
            : tr("targets.removeChannelTitle", { username: target.username })
        }
        description={tr("page.target.deleteDescription")}
        confirmLabel={
          isAdmin ? tr("page.target.deleteConfirm") : tr("targets.removeChannelConfirm")
        }
        destructive
        loading={busy === "delete"}
        onConfirm={() => void run("delete")}
      />
      <ConfirmDialog
        open={confirmStopOpen}
        onOpenChange={setConfirmStopOpen}
        title={tr("target.stopTitle", { username: target.username })}
        description={tr("target.stopDescription")}
        confirmLabel={tr("common.stop")}
        destructive
        loading={busy === "stop"}
        onConfirm={() => void run("stop")}
      />
      <Topbar
        title={showAdminUi ? `@${target.username}` : target.display_name || `@${target.username}`}
        subtitle={showAdminUi ? `${target.platform} · ${target.id}` : `@${target.username}`}
        actions={
          inspectUserId ? undefined : (
            // On mobile show icon only (with aria-label/title); from sm show labels
            // to keep the topbar compact without wrapping.
            <div className="flex items-center gap-1.5 sm:gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void toggleFavorite()}
                disabled={busy !== null}
                aria-label={
                  target.is_favorite
                    ? tr("targets.favoriteRemoveAria", { username: target.username })
                    : tr("targets.favoriteAddAria", { username: target.username })
                }
                aria-pressed={Boolean(target.is_favorite)}
                title={
                  target.is_favorite
                    ? tr("targets.favoriteRemoveAria", { username: target.username })
                    : tr("targets.favoriteAddAria", { username: target.username })
                }
                className={`touch-44 ${
                  target.is_favorite
                    ? "border-warn/40 bg-warn/12 text-warn"
                    : "text-muted-foreground"
                }`}
              >
                {busy === "favorite" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Star
                    className="h-3.5 w-3.5"
                    fill={target.is_favorite ? "currentColor" : "none"}
                    aria-hidden="true"
                  />
                )}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => run("toggle")}
                disabled={busy !== null}
                aria-label={target.status === "paused" ? tr("common.resume") : tr("common.pause")}
                title={target.status === "paused" ? tr("common.resume") : tr("common.pause")}
                className="touch-44"
              >
                {busy === "toggle" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : target.status === "paused" ? (
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span className="hidden sm:inline">
                  {target.status === "paused" ? tr("common.resume") : tr("common.pause")}
                </span>
              </Button>
              {isAdmin ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setConfirmStopOpen(true)}
                  disabled={busy !== null || !liveSession}
                  aria-label={tr("common.stop")}
                  title={tr("common.stop")}
                  className="touch-44"
                >
                  {busy === "stop" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Square className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span className="hidden sm:inline">{tr("common.stop")}</span>
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setConfirmOpen(true)}
                disabled={busy !== null}
                aria-label={tr("common.delete")}
                title={tr("common.delete")}
                className="touch-44 border-destructive/40 text-destructive hover:bg-destructive/10"
              >
                {busy === "delete" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span className="hidden sm:inline">{tr("common.delete")}</span>
              </Button>
            </div>
          )
        }
      />

      <div className="page-container">
        {inspectUserId ? (
          <section
            role="status"
            className="panel flex flex-wrap items-center justify-between gap-3 border-warn/40 bg-warn/10 px-4 py-3 text-xs"
          >
            <div className="flex items-center gap-2 text-foreground">
              <Eye className="h-4 w-4 shrink-0 text-warn" aria-hidden="true" />
              <span>
                {`Inspecting monitored channel for ${inspectEmail || inspectUserId} (Read-only mode — edit controls hidden).`}
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() =>
                void routeNavigate({
                  search: {
                    inspectUser: inspectUserId,
                    ...(inspectEmail ? { inspectEmail } : {}),
                    ...(isUserPreview ? {} : { preview: "user" }),
                  },
                  replace: true,
                  resetScroll: false,
                })
              }
            >
              {isUserPreview ? (
                <>
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  Admin view
                </>
              ) : (
                <>
                  <UserIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  Preview User UI
                </>
              )}
            </Button>
          </section>
        ) : null}

        {inspectUserId ? (
          <Link
            to="/users/$id"
            params={{ id: inspectUserId }}
            search={{
              tab: "targets",
              ...(isUserPreview ? { preview: "user" } : {}),
            }}
            className="touch-44 inline-flex min-h-[44px] items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground sm:min-h-7"
          >
            <ArrowLeft className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />{" "}
            {`Back to ${inspectEmail || "user"}'s workspace`}
          </Link>
        ) : (
          <Link
            to="/targets"
            className="touch-44 inline-flex min-h-[44px] items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground sm:min-h-7"
          >
            <ArrowLeft className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />{" "}
            {showAdminUi ? tr("page.target.all") : tr("target.allChannels")}
          </Link>
        )}

        {actionError ? <InlineApiError error={actionError} /> : null}

        {upload ? (
          <section className="panel p-4">
            <UploadProgressBar progress={upload} />
          </section>
        ) : null}

        <section className="panel-glass p-5 sm:p-6">
          <div className="flex flex-wrap items-center gap-4">
            <TargetAvatar
              username={target.username}
              displayName={target.display_name}
              avatarUrl={target.avatar_url}
              live={liveOverride}
              size={56}
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-display text-xl font-bold tracking-[-0.02em]">
                  {showAdminUi
                    ? `@${target.username}`
                    : target.display_name || `@${target.username}`}
                </span>
                <PlatformDot platform={target.platform} />
                <LiveBadge live={liveOverride} friendly={!showAdminUi} />
                <StatusPill status={target.status} friendly={!showAdminUi} />
              </div>
              {showAdminUi ? (
                <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                  id {target.id}
                </div>
              ) : target.display_name ? (
                <div className="mt-0.5 text-start font-mono text-xs text-muted-foreground">
                  <bdi dir="ltr">@{target.username}</bdi>
                </div>
              ) : null}
            </div>
          </div>

          {showAdminUi ? (
            <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <Stat label="quality_pref" value={target.quality_pref} />
              <Stat label="check_interval" value={`${target.check_interval_seconds}s`} />
              <Stat
                label="last_checked_at"
                value={target.last_checked_at ? fmtAgo(target.last_checked_at) : "—"}
              />
              <Stat
                label="last_live_at"
                value={target.last_live_at ? fmtAgo(target.last_live_at) : "—"}
              />
            </div>
          ) : (
            <div className="mt-5 grid gap-4 border-t border-border/70 pt-4 sm:grid-cols-3">
              <Stat
                label={tr("target.monitoringLabel")}
                value={
                  target.status === "paused"
                    ? tr("target.monitoringPaused")
                    : tr("target.monitoringAuto")
                }
              />
              <Stat
                label={tr("target.captureQualityLabel")}
                value={
                  target.quality_pref === "source"
                    ? tr("target.qualityOriginal")
                    : target.quality_pref.toUpperCase()
                }
              />
              <Stat
                label={tr("target.lastLiveLabel")}
                value={
                  target.last_live_at ? fmtAgo(target.last_live_at) : tr("target.lastLiveNotYet")
                }
              />
            </div>
          )}
        </section>

        {showAdminUi && liveSession ? (
          <section className="card-featured scanline p-5">
            <PanelHeader kicker="live session" title={`Session ${liveSession.id.slice(0, 8)}`} />
            <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <Stat label="status" value={liveSession.status} />
              <Stat label="quality" value={liveSession.quality ?? "—"} />
              <Stat label="elapsed" value={<LiveElapsed startedAt={liveSession.started_at} />} />
              <Stat
                label="heartbeat_at"
                value={liveSession.heartbeat_at ? fmtTime(liveSession.heartbeat_at) : "—"}
              />
            </div>
            <p className="mt-3 font-mono text-[11px] tabular-nums text-muted-foreground">
              worker {liveSession.worker_id ?? "—"} · room {liveSession.room_external_id ?? "—"}
            </p>
          </section>
        ) : null}

        {showAdminUi ? (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <section className="panel">
              <div className="border-b border-border px-5 py-3">
                <PanelHeader kicker="sessions" title={tr("target.recentSessions")} />
              </div>
              {sessionsState.initialLoading ? (
                <RowSkeleton rows={4} />
              ) : sessionsState.error ? (
                <LoadError error={sessionsState.error} onRetry={sessionsState.refetch} />
              ) : sessions.length === 0 ? (
                <div className="p-10 text-center text-sm text-muted-foreground">
                  {tr("target.noSessions")}
                </div>
              ) : (
                <div className="divide-y divide-border">
                  {sessions.map((s) => (
                    <div key={s.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
                      <StatusPill status={s.status} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-xs">{s.title || s.id}</div>
                        <div className="mt-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                          {s.started_at ? fmtAgo(s.started_at) : tr("target.notStarted")}
                          {s.ended_at ? ` → ${fmtTime(s.ended_at)}` : ""} · {s.quality ?? "—"}
                        </div>
                        {s.error_message ? (
                          <div role="alert" className="mt-1 font-mono text-[11px] text-destructive">
                            {s.error_message}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="panel">
              <div className="border-b border-border px-5 py-3">
                <PanelHeader
                  kicker="recordings"
                  title={
                    recordingsTotal !== null
                      ? `${tr("target.recordingsList")} (${recordingsTotal.toLocaleString()})`
                      : tr("target.recordingsList")
                  }
                />
              </div>
              {recordingsState.initialLoading ? (
                <RowSkeleton rows={3} />
              ) : recordingsState.error ? (
                <LoadError error={recordingsState.error} onRetry={recordingsState.refetch} />
              ) : recordings.length === 0 ? (
                <div className="p-10 text-center text-sm text-muted-foreground">
                  {tr("target.noRecordings")}
                </div>
              ) : (
                <>
                  <div className="divide-y divide-border">
                    {recordings.map((r, idx) => (
                      <Link
                        key={r.id}
                        to="/recordings/$id"
                        params={{ id: r.id }}
                        search={
                          (inspectUserId
                            ? {
                                inspectUser: inspectUserId,
                                ...(inspectEmail ? { inspectEmail } : {}),
                                ...(isUserPreview ? { preview: "user" } : {}),
                              }
                            : undefined) as never
                        }
                        className="flex items-center gap-3 px-5 py-3 transition-colors hover:bg-surface-2/40"
                      >
                        <div className="h-10 w-16 shrink-0 overflow-hidden rounded bg-black">
                          <RecordingThumb
                            recordingId={r.id}
                            thumbnailKey={r.thumbnail_key}
                            thumbnailUrl={r.thumbnail_url}
                            label=""
                            eager={idx < 6}
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium">
                            {formatRecordingTitle({
                              recording: r,
                              target,
                              lang,
                              includeCreator: false,
                            })}
                          </div>
                          <div className="font-mono text-[11px] tabular-nums text-muted-foreground">
                            {fmtDuration(r.duration_seconds)} · {fmtBytes(r.file_size_bytes)} ·{" "}
                            {r.format}
                          </div>
                        </div>
                      </Link>
                    ))}
                  </div>
                  {recPage > 1 ||
                  recordingsHasMore ||
                  (recordingsTotal !== null && recordingsTotal > TARGET_REC_PAGE_SIZE) ? (
                    <div className="border-t border-border px-5 py-3">
                      <PaginationBar
                        compact
                        page={recPage}
                        pageSize={TARGET_REC_PAGE_SIZE}
                        rowCount={recordings.length}
                        total={recordingsTotal}
                        hasNextPage={recordingsHasMore}
                        loading={recordingsState.isPlaceholderData}
                        onPageChange={handleRecPageChange}
                      />
                    </div>
                  ) : null}
                </>
              )}
            </section>
          </div>
        ) : (
          <section className="space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="section-heading">{tr("target.recordingsList")}</h2>
                <p className="text-xs text-muted-foreground">
                  {tr("target.savedVideosCount", { n: recordingsTotal ?? recordings.length })}
                </p>
              </div>
              {recordings.length > 0 && !inspectUserId ? (
                <Button asChild variant="outline" size="sm">
                  <Link to="/recordings">{tr("target.allRecordings")}</Link>
                </Button>
              ) : null}
            </div>

            {recordingsState.initialLoading ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="panel overflow-hidden">
                    <div className="sk-shimmer aspect-video w-full" />
                    <div className="space-y-2 p-4">
                      <div className="sk-shimmer h-4 w-3/4 rounded" />
                      <div className="sk-shimmer h-3 w-1/2 rounded" />
                    </div>
                  </div>
                ))}
              </div>
            ) : recordingsState.error ? (
              <div className="panel">
                <LoadError error={recordingsState.error} onRetry={recordingsState.refetch} />
              </div>
            ) : recordings.length === 0 ? (
              <div className="panel p-12 text-center text-sm text-muted-foreground">
                {tr("target.noRecordings")}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {recordings.map((r, idx) => (
                    <Link
                      key={r.id}
                      to="/recordings/$id"
                      params={{ id: r.id }}
                      search={
                        (inspectUserId
                          ? {
                              inspectUser: inspectUserId,
                              ...(inspectEmail ? { inspectEmail } : {}),
                              ...(isUserPreview ? { preview: "user" } : {}),
                            }
                          : undefined) as never
                      }
                      className="panel group overflow-hidden transition-colors duration-150 hover:border-border-accent-coral"
                    >
                      <div className="relative aspect-video overflow-hidden bg-canvas">
                        <div className="h-full w-full transition-transform duration-500 group-hover:scale-105">
                          <RecordingThumb
                            recordingId={r.id}
                            thumbnailKey={r.thumbnail_key}
                            thumbnailUrl={r.thumbnail_url}
                            eager={idx < 6}
                          />
                        </div>
                        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-black/80 to-transparent" />
                        <span
                          dir="ltr"
                          className="absolute bottom-2 end-2 rounded bg-background/85 px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
                        >
                          {fmtDuration(r.duration_seconds)}
                        </span>
                      </div>
                      <div className="space-y-1 p-4">
                        <div className="truncate text-sm font-medium group-hover:text-primary">
                          {formatRecordingTitle({
                            recording: r,
                            target,
                            lang,
                            includeCreator: false,
                          })}
                        </div>
                        <div className="text-xs tabular-nums text-muted-foreground">
                          {fmtAgo(r.created_at)} · {fmtBytes(r.file_size_bytes)}
                          {r.resolution ? ` · ${r.resolution}` : ""}
                        </div>
                      </div>
                    </Link>
                  ))}
                </div>
                {recPage > 1 ||
                recordingsHasMore ||
                (recordingsTotal !== null && recordingsTotal > TARGET_REC_PAGE_SIZE) ? (
                  <PaginationBar
                    page={recPage}
                    pageSize={TARGET_REC_PAGE_SIZE}
                    rowCount={recordings.length}
                    total={recordingsTotal}
                    hasNextPage={recordingsHasMore}
                    loading={recordingsState.isPlaceholderData}
                    onPageChange={handleRecPageChange}
                  />
                ) : null}
              </>
            )}
          </section>
        )}
      </div>
    </>
  );
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <div className="data-label">{label}</div>
      <div className="mt-0.5 truncate text-sm font-semibold tabular-nums">{value}</div>
    </div>
  );
}

function PanelHeader({ kicker, title }: { kicker: string; title: string }) {
  return (
    <div>
      <div className="data-label">{kicker}</div>
      <h2 className="truncate text-sm font-semibold">{title}</h2>
    </div>
  );
}

function RowSkeleton({ rows }: { rows: number }) {
  return (
    <div className="space-y-3 p-5">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="sk-shimmer h-12 rounded bg-surface-2" />
      ))}
    </div>
  );
}
