import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  ArrowLeft,
  Eye,
  Loader2,
  Pause,
  Play,
  ShieldCheck,
  Square,
  Trash2,
  User as UserIcon,
} from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { LiveBadge, PlatformDot, StatusPill } from "@/components/badges";
import { lazyToast as toast } from "@/lib/lazy-toast";
import { LoadError } from "@/components/load-error";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { RecordingThumb } from "@/components/recording-thumb";
import { fmtAgo, fmtBytes, fmtDuration, fmtTime } from "@/lib/format";
import { describeApiError } from "@/lib/api-client";
import type { SessionOut } from "@/lib/api-types";
import { useQuery } from "@tanstack/react-query";
import { qk, useRepoQuery } from "@/lib/queries";
import { recordingsRepository } from "@/lib/repositories/recordings";
import { targetsRepository } from "@/lib/repositories/targets";
import { useIsLive, useUploadProgress } from "@/hooks/use-live-events";
import { TargetAvatar } from "@/components/target-avatar";
import { UploadProgressBar } from "@/components/upload-progress";
import { formatRecordingTitle } from "@/lib/recording-display";
import { Button } from "@/components/ui/button";
import { useLang, useT } from "@/lib/i18n";
import { useCurrentUser } from "@/lib/use-current-user";

type TargetDetailSearch = {
  inspectUser?: string;
  inspectEmail?: string;
  preview?: "user";
};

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
  const vi = lang === "vi";
  const { isAdmin } = useCurrentUser();
  const { id } = Route.useParams();
  const routeSearch = Route.useSearch();
  const routeNavigate = Route.useNavigate();
  const navigate = useNavigate();
  const inspectUserId = isAdmin ? (routeSearch.inspectUser ?? null) : null;
  const inspectEmail = isAdmin ? (routeSearch.inspectEmail ?? null) : null;
  const isUserPreview = Boolean(inspectUserId && routeSearch.preview === "user");
  const showAdminUi = isAdmin && !isUserPreview;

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
  const recordingsState = useRepoQuery(
    qk.recordings({ target_id: id, limit: 20, user_id: inspectUserId ?? undefined }),
    () =>
      recordingsRepository.list({
        target_id: id,
        limit: 20,
        user_id: inspectUserId ?? undefined,
      }),
  );

  const target = targetState.data;
  const sessions = sessionsState.data ?? [];
  const recordings = recordingsState.data ?? [];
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
  // Tien trinh upload len Cloud Archive sau khi bam Stop (SSE session.upload_progress).
  const upload = useUploadProgress(id);
  const [busy, setBusy] = useState<"toggle" | "stop" | "delete" | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmStopOpen, setConfirmStopOpen] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);

  async function run(kind: "toggle" | "stop" | "delete") {
    if (!target) return;
    setBusy(kind);
    setActionError(null);
    try {
      if (kind === "toggle") {
        await targetsRepository.update(target.id, { enabled: target.status === "paused" });
        targetState.refetch();
      } else if (kind === "stop") {
        await targetsRepository.stop(target.id);
        setConfirmStopOpen(false);
        sessionsState.refetch();
      } else {
        const result = await targetsRepository.remove(target.id);
        if (isAdmin) {
          toast.success(tr("target.deletedToast").replace("{username}", target.username), {
            description: tr("target.deletedToastDesc")
              .replace("{sessions}", String(result.stopped_sessions?.length ?? 0))
              .replace("{recordings}", String(result.deleting_recordings?.length ?? 0)),
          });
        } else {
          toast.success(vi ? `Đã xoá kênh @${target.username}` : `Removed @${target.username}`);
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
          title={isAdmin ? tr("page.target.title") : vi ? "Kênh theo dõi" : "Channel"}
          subtitle={tr("page.target.loading")}
        />
        <div className="page-container">
          <Link
            to="/targets"
            className="touch-44 inline-flex min-h-[44px] items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground sm:min-h-7"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />{" "}
            {isAdmin ? tr("page.target.all") : vi ? "Tất cả kênh theo dõi" : "All channels"}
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
          title={isAdmin ? tr("page.target.title") : vi ? "Kênh theo dõi" : "Channel"}
          subtitle={tr("target.infoSubtitle")}
        />
        <div className="page-container">
          <Link
            to="/targets"
            className="touch-44 inline-flex min-h-[44px] items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground sm:min-h-7"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />{" "}
            {isAdmin ? tr("page.target.all") : vi ? "Tất cả kênh theo dõi" : "All channels"}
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
            : vi
              ? `Xoá kênh @${target.username}?`
              : `Remove @${target.username}?`
        }
        description={tr("page.target.deleteDescription")}
        confirmLabel={
          isAdmin ? tr("page.target.deleteConfirm") : vi ? "Xoá kênh" : "Remove channel"
        }
        destructive
        loading={busy === "delete"}
        onConfirm={() => void run("delete")}
      />
      <ConfirmDialog
        open={confirmStopOpen}
        onOpenChange={setConfirmStopOpen}
        title={vi ? `Dừng phiên ghi @${target.username}?` : `Stop recording @${target.username}?`}
        description={
          vi
            ? "Phiên ghi hình hiện tại sẽ kết thúc và tải đoạn video đã ghi lên lưu trữ."
            : "The current recording session will stop and upload captured footage."
        }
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
            // Trên mobile chỉ hiện icon (có aria-label/title), từ sm hiện cả nhãn —
            // giữ topbar gọn, tránh phải xuống dòng nhiều lần.
            <div className="flex items-center gap-1.5 sm:gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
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
                variant="ghost"
                onClick={() => setConfirmOpen(true)}
                disabled={busy !== null}
                aria-label={tr("common.delete")}
                title={tr("common.delete")}
                className="touch-44"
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
                {vi
                  ? `Đang xem kênh theo dõi của ${inspectEmail || inspectUserId} (Chế độ chỉ đọc — các nút tạm dừng/dừng/xoá đã ẩn).`
                  : `Inspecting monitored channel for ${inspectEmail || inspectUserId} (Read-only mode — edit controls hidden).`}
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
                })
              }
            >
              {isUserPreview ? (
                <>
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  {vi ? "Góc nhìn Quản trị" : "Admin view"}
                </>
              ) : (
                <>
                  <UserIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  {vi ? "Xem trước UI User" : "Preview User UI"}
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
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />{" "}
            {vi
              ? `Quay lại không gian của ${inspectEmail || "người dùng"}`
              : `Back to ${inspectEmail || "user"}'s workspace`}
          </Link>
        ) : (
          <Link
            to="/targets"
            className="touch-44 inline-flex min-h-[44px] items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground sm:min-h-7"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />{" "}
            {showAdminUi ? tr("page.target.all") : vi ? "Tất cả kênh theo dõi" : "All channels"}
          </Link>
        )}

        {actionError ? <InlineError error={actionError} /> : null}

        {upload ? (
          <section className="panel p-4">
            <UploadProgressBar progress={upload} />
          </section>
        ) : null}

        <section className="panel p-5">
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
                <span className="text-lg font-semibold">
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
                <div className="mt-0.5 font-mono text-xs text-muted-foreground">
                  @{target.username}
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
                label={vi ? "Chế độ theo dõi" : "Monitoring"}
                value={
                  target.status === "paused"
                    ? vi
                      ? "Đang tạm dừng"
                      : "Paused"
                    : vi
                      ? "Tự động 24/7"
                      : "Auto 24/7"
                }
              />
              <Stat
                label={vi ? "Chất lượng ghi" : "Capture quality"}
                value={
                  target.quality_pref === "source"
                    ? vi
                      ? "Bản gốc"
                      : "Original"
                    : target.quality_pref.toUpperCase()
                }
              />
              <Stat
                label={vi ? "Lên sóng gần nhất" : "Last live"}
                value={
                  target.last_live_at
                    ? fmtAgo(target.last_live_at)
                    : vi
                      ? "Chưa ghi nhận"
                      : "Not yet"
                }
              />
            </div>
          )}
        </section>

        {showAdminUi && liveSession ? (
          <section className="panel scanline p-5">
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
                <PanelHeader kicker="recordings" title={tr("target.recordingsList")} />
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
                <div className="divide-y divide-border">
                  {recordings.map((r) => (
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
              )}
            </section>
          </div>
        ) : (
          <section className="space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="section-heading">{tr("target.recordingsList")}</h2>
                <p className="text-xs text-muted-foreground">
                  {vi
                    ? `${recordings.length} video đã lưu tự động từ kênh này`
                    : `${recordings.length} saved videos from this creator`}
                </p>
              </div>
              {recordings.length > 0 && !inspectUserId ? (
                <Button asChild variant="outline" size="sm">
                  <Link to="/recordings">{vi ? "Xem tất cả bản ghi" : "All recordings"}</Link>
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
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {recordings.map((r) => (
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
                    className="panel group overflow-hidden transition-colors hover:border-primary/40"
                  >
                    <div className="relative aspect-video overflow-hidden bg-black">
                      <div className="h-full w-full transition-transform duration-500 group-hover:scale-105">
                        <RecordingThumb
                          recordingId={r.id}
                          thumbnailKey={r.thumbnail_key}
                          thumbnailUrl={r.thumbnail_url}
                        />
                      </div>
                      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-black/80 to-transparent" />
                      <span className="absolute bottom-2 right-2 rounded bg-background/85 px-1.5 py-0.5 font-mono text-[10px] tabular-nums">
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

function InlineError({ error }: { error: unknown }) {
  const described = describeApiError(error);
  return (
    <div
      role="alert"
      className="rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3"
    >
      <div className="text-xs font-medium text-destructive">{described.title}</div>
      <div className="mt-0.5 text-[11px] text-muted-foreground">{described.message}</div>
    </div>
  );
}
