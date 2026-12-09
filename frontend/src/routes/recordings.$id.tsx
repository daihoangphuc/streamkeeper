import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  Download,
  Eye,
  FileVideo,
  Loader2,
  Lock,
  ShieldCheck,
  Trash2,
  User as UserIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import { Topbar } from "@/components/app-shell";
import { PlatformDot } from "@/components/badges";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/load-error";
import { ExportJobPanel } from "@/components/recordings/recording-export-panel";
import { RecordingMetadataSidebar } from "@/components/recordings/recording-metadata-sidebar";
import { TargetAvatar } from "@/components/target-avatar";
import { Button } from "@/components/ui/button";
import { DeleteProgressBar } from "@/components/upload-progress";
import { RecordingPlayer } from "@/components/video-player";
import { preloadHlsModule } from "@/components/player/use-hls-player";
import { useDeleteProgress } from "@/hooks/use-live-events";
import { ApiError, apiUrl, describeApiError } from "@/lib/api-client";
import type { ExportJobOut, RecordingOut, SessionOut, TargetOut } from "@/lib/api-types";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { useLang, useT } from "@/lib/i18n";
import { getResumeSeconds, getWatchProgress } from "@/lib/player-prefs";
import { getGlobalQueryClient, qk } from "@/lib/queries";
import {
  deleteProgressPercent,
  formatRecordingTitle,
  isDeleting,
  isSegmented,
} from "@/lib/recording-display";
import { recordingsRepository } from "@/lib/repositories/recordings";
import { sessionsRepository } from "@/lib/repositories/sessions";
import { targetsRepository } from "@/lib/repositories/targets";
import { useBillingVisibility } from "@/lib/use-billing-visibility";
import { useCurrentUser } from "@/lib/use-current-user";

type RecordingDetailSearch = {
  inspectUser?: string;
  inspectEmail?: string;
  preview?: "user";
};

export const Route = createFileRoute("/recordings/$id")({
  validateSearch: (search: Record<string, unknown>): RecordingDetailSearch => {
    const out: RecordingDetailSearch = {};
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
    meta: [{ title: "Recording — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: RecordingDetail,
});

function findCachedRecording(recordingId: string): RecordingOut | undefined {
  const qc = getGlobalQueryClient();
  if (!qc) return undefined;
  for (const [, data] of qc.getQueriesData<{ rows?: Array<{ recording?: RecordingOut }> }>({
    queryKey: ["recordings-page"],
  })) {
    const hit = data?.rows?.find((item) => item?.recording?.id === recordingId)?.recording;
    if (hit) return hit;
  }
  for (const [, data] of qc.getQueriesData<RecordingOut[]>({ queryKey: ["recordings"] })) {
    if (Array.isArray(data)) {
      const hit = data.find((item) => item?.id === recordingId);
      if (hit) return hit;
    }
  }
  for (const [, data] of qc.getQueriesData<{ recordings?: RecordingOut[] }>({
    queryKey: ["overview"],
  })) {
    const hit = data?.recordings?.find((item) => item?.id === recordingId);
    if (hit) return hit;
  }
  return undefined;
}

function RecordingDetail() {
  const tr = useT();
  const lang = useLang();
  const vi = lang === "vi";
  const { canExportMp4, isAdmin, isPlanExpired } = useCurrentUser();
  const { billingVisible } = useBillingVisibility();
  const { id } = Route.useParams();
  const routeSearch = Route.useSearch();
  const routeNavigate = Route.useNavigate();
  const navigate = useNavigate();
  const inspectUserId = isAdmin ? (routeSearch.inspectUser ?? null) : null;
  const inspectEmail = isAdmin ? (routeSearch.inspectEmail ?? null) : null;
  const isUserPreview = Boolean(inspectUserId && routeSearch.preview === "user");
  const showAdminUi = isAdmin && !isUserPreview;

  useEffect(() => {
    preloadHlsModule();
  }, []);

  const recordingQuery = useQuery<RecordingOut, Error>({
    queryKey: qk.recording(id),
    queryFn: () => recordingsRepository.get(id),
    initialData: () => findCachedRecording(id),
    initialDataUpdatedAt: 0,
    staleTime: 30_000,
    gcTime: 600_000,
    retry: (failureCount, error) => {
      if (
        error instanceof ApiError &&
        (error.status === 401 || error.status === 403 || error.status === 429)
      ) {
        return false;
      }
      return failureCount < 1;
    },
    refetchOnWindowFocus: false,
  });
  const playbackQuery = useQuery<{ url: string; format?: string } | null>({
    queryKey: qk.playback(id),
    queryFn: () => {
      const startSeconds = getResumeSeconds(getWatchProgress(id)) ?? undefined;
      return recordingsRepository
        .playback(id, startSeconds ? { startSeconds } : undefined)
        .catch(() => null);
    },
    staleTime: 30 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const [resolvedDurationById, setResolvedDurationById] = useState<{
    id: string;
    value: number;
  } | null>(null);
  const resolvedDuration = resolvedDurationById?.id === id ? resolvedDurationById.value : null;

  const initialLoading = recordingQuery.isPending && recordingQuery.data === undefined;

  const [busy, setBusy] = useState<"delete" | "export" | "download" | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const actionErrorInfo = actionError ? describeApiError(actionError) : null;
  const [exportJob, setExportJob] = useState<ExportJobOut | null>(null);
  const downloadedJobRef = useRef<string | null>(null);
  const exportStartedAtRef = useRef<number | null>(null);
  const [exportDurationMs, setExportDurationMs] = useState<number | null>(null);
  const clientExportAbortRef = useRef<AbortController | null>(null);
  const clientBlobUrlRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      clientExportAbortRef.current?.abort();
      if (clientBlobUrlRef.current) {
        URL.revokeObjectURL(clientBlobUrlRef.current);
        clientBlobUrlRef.current = null;
      }
    };
  }, []);

  const recording = recordingQuery.data ?? null;
  const displayDurationSeconds =
    recording &&
    resolvedDuration !== null &&
    Math.abs(resolvedDuration - (recording.duration_seconds ?? 0)) > 10
      ? resolvedDuration
      : recording?.duration_seconds;

  const sessionId = recording?.session_id ?? null;
  const sessionQuery = useQuery<SessionOut | null>({
    queryKey: ["session-detail", sessionId, inspectUserId ? "all" : "mine"],
    queryFn: () =>
      sessionId
        ? sessionsRepository
            .get(sessionId, inspectUserId ? { scope: "all" } : undefined)
            .catch(() => null)
        : null,
    enabled: Boolean(sessionId && (showAdminUi || !recording?.target_id)),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const session = sessionQuery.data ?? null;

  const targetId = recording?.target_id ?? session?.target_id ?? null;
  const targetQuery = useQuery<TargetOut | null>({
    queryKey: qk.target(targetId ?? "", inspectUserId ?? undefined),
    queryFn: () =>
      targetId
        ? targetsRepository
            .get(targetId, inspectUserId ? { userId: inspectUserId } : undefined)
            .catch(() => null)
        : null,
    initialData: () => {
      if (!targetId || inspectUserId) return undefined;
      return getGlobalQueryClient()
        ?.getQueryData<TargetOut[]>(qk.targets())
        ?.find((t) => t.id === targetId);
    },
    enabled: Boolean(targetId),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const target = targetQuery.data ?? null;

  const deleteProgress = useDeleteProgress(id);

  async function remove() {
    if (!recording || busy !== null) return;
    setBusy("delete");
    setActionError(null);
    try {
      await recordingsRepository.remove(recording.id);
      toast.success(
        isAdmin
          ? "Đã nhận yêu cầu xoá (202 accepted)"
          : vi
            ? "Đã xoá bản ghi"
            : "Recording deleted",
        isAdmin
          ? { description: "Backend xử lý bất đồng bộ; trạng thái sẽ chuyển sang deleting." }
          : undefined,
      );
      setConfirmOpen(false);
      void navigate({ to: "/recordings" });
    } catch (err) {
      setActionError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
      setBusy(null);
    }
  }

  function finishExport(job: ExportJobOut) {
    if (!job.download_url || downloadedJobRef.current === job.job_id) return;
    downloadedJobRef.current = job.job_id;
    if (exportStartedAtRef.current) {
      setExportDurationMs(Date.now() - exportStartedAtRef.current);
    }
    const a = document.createElement("a");
    a.href = job.download_url.startsWith("blob:") ? job.download_url : apiUrl(job.download_url);
    a.rel = "noopener";
    a.download = `${recording?.id ?? job.job_id}.mp4`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast.success(vi ? "File MP4 đã sẵn sàng" : "MP4 file is ready", {
      description: vi ? "Trình duyệt đang tải file về." : "Your browser download has started.",
    });
  }

  function showExportUpgradeToast() {
    if (!billingVisible) {
      toast.info(
        isPlanExpired
          ? vi
            ? "Thời gian dùng thử 7 ngày đã hết hạn — tính năng xuất/tải MP4 đã tạm ngưng. Bạn vẫn có thể xem lại video trực tuyến."
            : "Your 7-day free trial has expired — MP4 export is paused. You can still watch recordings online."
          : vi
            ? "Tính năng Xuất/Tải MP4 hiện đang tạm khóa cho tài khoản của bạn."
            : "MP4 export is currently unavailable for your account.",
      );
      return;
    }
    toast.info(
      vi
        ? "Tính năng Xuất MP4 dành cho gói Pro trở lên (10 kênh + Tải MP4 không giới hạn)."
        : "MP4 export requires a Pro plan or higher.",
      {
        action: {
          label: vi ? "Xem bảng giá" : "View pricing",
          onClick: () => {
            void navigate({ to: "/pricing" });
          },
        },
      },
    );
  }

  async function startDirectDownload() {
    if (!recording || busy !== null) return;
    if (!canExportMp4) {
      showExportUpgradeToast();
      return;
    }
    setBusy("download");
    setActionError(null);
    try {
      const signedUrl = await recordingsRepository.downloadUrl(recording.id);
      const a = document.createElement("a");
      a.href = signedUrl;
      a.rel = "noopener";
      a.download = "";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      setActionError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
    } finally {
      setBusy(null);
    }
  }

  async function startServerExport(recordingId: string) {
    const created = await recordingsRepository.createExportJob(recordingId);
    const job =
      created.state === "done" || created.cached
        ? await recordingsRepository.getExportJob(created.job_id)
        : created;
    setExportJob(job);
    if (job.state === "done") finishExport(job);
  }

  async function startExport() {
    if (!recording || busy !== null) return;
    if (!canExportMp4) {
      showExportUpgradeToast();
      return;
    }
    setBusy("export");
    setActionError(null);
    downloadedJobRef.current = null;
    exportStartedAtRef.current = Date.now();
    setExportDurationMs(null);
    if (clientBlobUrlRef.current) {
      URL.revokeObjectURL(clientBlobUrlRef.current);
      clientBlobUrlRef.current = null;
    }

    try {
      const playback =
        playbackQuery.data ?? (await recordingsRepository.playback(recording.id).catch(() => null));
      const isHlsSource = Boolean(
        playback?.url && (/\.m3u8(?:$|\?)/i.test(playback.url) || playback.format === "hls"),
      );

      if (isHlsSource && playback) {
        const remuxer = await import("@/lib/client-mp4-remuxer");
        const estBytes = recording.file_size_bytes ?? null;
        let writableSink: Awaited<ReturnType<typeof remuxer.openSaveFileSink>> = null;
        const needsDiskStream =
          typeof estBytes === "number" && estBytes > remuxer.CLIENT_REMUX_MAX_BLOB_BYTES;

        let tryClientRemux = true;
        if (needsDiskStream) {
          if (remuxer.supportsSaveFilePicker()) {
            try {
              writableSink = await remuxer.openSaveFileSink(`${recording.id}.mp4`);
            } catch (pickerErr) {
              if (remuxer.isAbortError(pickerErr)) {
                return;
              }
              tryClientRemux = false;
            }
          } else {
            tryClientRemux = false;
          }
        }

        if (tryClientRemux) {
          const localJobId = `local-${recording.id.slice(0, 8)}`;
          const abortCtrl = new AbortController();
          clientExportAbortRef.current = abortCtrl;
          setExportJob({
            job_id: localJobId,
            state: "running",
            phase: "downloading",
            percent: 0,
            queue_position: 0,
            downloaded: 0,
            download_total: null,
            error: null,
            download_url: null,
            cached: false,
          });
          try {
            const result = await remuxer.remuxHlsToMp4({
              playlistUrl: apiUrl(playback.url),
              estimatedBytes: estBytes,
              signal: abortCtrl.signal,
              writableSink: writableSink ?? undefined,
              onProgress: (p) => {
                setExportJob({
                  job_id: localJobId,
                  state: p.phase === "done" ? "done" : "running",
                  phase: p.phase === "done" ? "remuxing" : p.phase,
                  percent: p.percent,
                  queue_position: 0,
                  downloaded: p.completedSegments,
                  download_total: p.totalSegments,
                  error: null,
                  download_url: null,
                  cached: false,
                });
              },
            });

            if (result.blob) {
              const blobUrl = URL.createObjectURL(result.blob);
              clientBlobUrlRef.current = blobUrl;
              const doneJob: ExportJobOut = {
                job_id: localJobId,
                state: "done",
                phase: "remuxing",
                percent: 100,
                queue_position: 0,
                downloaded: result.segmentCount,
                download_total: result.segmentCount,
                error: null,
                download_url: blobUrl,
                cached: false,
              };
              setExportJob(doneJob);
              finishExport(doneJob);
              return;
            }

            if (exportStartedAtRef.current) {
              setExportDurationMs(Date.now() - exportStartedAtRef.current);
            }
            setExportJob({
              job_id: localJobId,
              state: "done",
              phase: "remuxing",
              percent: 100,
              queue_position: 0,
              downloaded: result.segmentCount,
              download_total: result.segmentCount,
              error: null,
              download_url: null,
              cached: false,
            });
            toast.success(vi ? "Đã lưu file MP4 vào máy" : "MP4 saved to disk", {
              description: vi
                ? "Video được ghép trực tiếp trên trình duyệt."
                : "Video was remuxed directly in your browser.",
            });
            return;
          } catch (clientErr) {
            if (remuxer.isAbortError(clientErr)) {
              setExportJob((prev) =>
                prev ? { ...prev, state: "failed", error: "cancelled" } : null,
              );
              return;
            }
            // Transparently fall back to server-side export for unsupported codecs/streams
          } finally {
            if (clientExportAbortRef.current === abortCtrl) {
              clientExportAbortRef.current = null;
            }
          }
        }
      }

      await startServerExport(recording.id);
    } catch (err) {
      setActionError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
    } finally {
      setBusy(null);
    }
  }

  async function cancelExport() {
    const jid = exportJob?.job_id;
    if (!jid) return;
    if (jid.startsWith("local-")) {
      clientExportAbortRef.current?.abort();
      clientExportAbortRef.current = null;
      setExportJob((prev) => (prev ? { ...prev, state: "failed", error: "cancelled" } : null));
      toast.info(
        isAdmin
          ? "Đã huỷ ghép MP4 trên trình duyệt"
          : vi
            ? "Đã huỷ yêu cầu xuất video"
            : "Export cancelled",
      );
      return;
    }
    try {
      await recordingsRepository.cancelExportJob(jid);
      setExportJob((prev) => (prev ? { ...prev, state: "failed", error: "cancelled" } : null));
      toast.info(
        isAdmin ? "Đã huỷ job export" : vi ? "Đã huỷ yêu cầu xuất video" : "Export cancelled",
        isAdmin ? { description: "Job queued đã được gỡ khỏi hàng đợi." } : undefined,
      );
    } catch (err) {
      const status = (err as { status?: number })?.status;
      const info = describeApiError(err);
      toast.error(
        isAdmin
          ? status === 409
            ? "Job đang remux, không huỷ được"
            : info.title
          : status === 409
            ? vi
              ? "Video đang được hoàn tất, không thể huỷ"
              : "Video is finalizing and cannot be cancelled"
            : info.title,
        {
          description: isAdmin
            ? status === 409
              ? "ffmpeg -c copy chỉ mất vài giây nữa, vui lòng đợi thêm."
              : info.message
            : status === 409
              ? vi
                ? "Quá trình tạo file MP4 chỉ mất vài giây nữa."
                : "Your MP4 file will be ready in a few seconds."
              : info.message,
        },
      );
    }
  }

  const jobId = exportJob?.job_id ?? null;
  const exportCtxRef = useRef({ vi, isAdmin, finishExport });
  useEffect(() => {
    exportCtxRef.current = { vi, isAdmin, finishExport };
  });

  useEffect(() => {
    if (!jobId || jobId.startsWith("local-")) return;
    if (exportJob?.state === "done" || exportJob?.state === "failed") return;
    let cancelled = false;
    let failCount = 0;
    const startedAt = Date.now();
    const MAX_POLL_MS = 5 * 60 * 1000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      const { vi: isVi, finishExport: completeExport } = exportCtxRef.current;
      if (Date.now() - startedAt > MAX_POLL_MS) {
        window.clearInterval(timer);
        if (!cancelled) {
          toast.error(isVi ? "Xuất video quá lâu" : "Export timed out", {
            description: isVi
              ? "Quá trình tạo MP4 mất nhiều thời gian hơn dự kiến, vui lòng thử lại."
              : "Export took longer than expected. Please try again.",
          });
        }
        return;
      }
      void (async () => {
        try {
          const next = await recordingsRepository.getExportJob(jobId);
          if (cancelled) return;
          const ctx = exportCtxRef.current;
          failCount = 0;
          setExportJob(next);
          if (next.state === "done") {
            window.clearInterval(timer);
            completeExport(next);
          } else if (next.state === "failed") {
            window.clearInterval(timer);
            toast.error(ctx.vi ? "Xuất MP4 thất bại" : "Export failed", {
              description: ctx.isAdmin
                ? (next.error ?? "ffmpeg không tạo được file MP4.")
                : ctx.vi
                  ? "Không thể tạo file MP4 lúc này. Vui lòng thử lại."
                  : "Could not create the MP4 file right now. Please try again.",
            });
          }
        } catch (err: unknown) {
          if (cancelled) return;
          const ctx = exportCtxRef.current;
          failCount++;
          const status = (err as { status?: number })?.status;
          if (status === 404 || failCount > 8) {
            window.clearInterval(timer);
            setExportJob((prev) =>
              prev
                ? { ...prev, state: "failed", error: "Job không tồn tại hoặc đã hết hạn." }
                : null,
            );
            toast.error(
              ctx.vi
                ? "Không thể theo dõi tiến trình xuất file"
                : "Unable to track export progress",
              {
                description: ctx.isAdmin
                  ? "Job export không tồn tại hoặc đã hết hạn trên máy chủ."
                  : ctx.vi
                    ? "Yêu cầu đã hết hạn, vui lòng nhấn Xuất MP4 lại."
                    : "The export session expired. Please try again.",
              },
            );
          }
        }
      })();
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [jobId, exportJob?.state]);

  if (initialLoading) {
    return (
      <>
        <Topbar title={tr("page.recording.title")} subtitle={tr("page.recording.loading")} />
        <div className="page-container">
          <div className="flex items-center justify-between gap-2">
            <div className="sk-shimmer h-7 w-32 rounded" />
            <div className="flex items-center gap-2">
              <div className="sk-shimmer h-9 w-24 rounded-md lg:h-7" />
              <div className="sk-shimmer h-9 w-16 rounded-md lg:h-7" />
            </div>
          </div>
          <div
            className={
              isAdmin
                ? "sk-fade-in grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"
                : "sk-fade-in mx-auto w-full max-w-5xl"
            }
          >
            <div className="panel overflow-hidden">
              <div className="relative aspect-video w-full overflow-hidden bg-black">
                <div className="sk-shimmer absolute inset-0 opacity-30" />
                <div className="absolute inset-0 grid place-items-center">
                  <div className="flex items-center gap-2 rounded-full bg-background/85 px-4 py-2 font-mono text-xs text-muted-foreground">
                    <span
                      aria-hidden="true"
                      className="sk-spinner inline-block h-4 w-4 rounded-full border-2 border-muted-foreground/30 border-t-primary"
                    />
                    <span>{vi ? "Đang chuẩn bị trình phát…" : "Preparing player…"}</span>
                  </div>
                </div>
              </div>
              <div className="space-y-3 border-t border-border p-4 sm:p-5">
                <div className="sk-shimmer h-5 w-3/4 rounded" />
                <div className="sk-shimmer h-3 w-48 rounded" />
                <div className="flex items-center gap-3 border-t border-border/70 pt-4">
                  <div className="sk-shimmer h-10 w-10 rounded-full" />
                  <div className="space-y-1.5">
                    <div className="sk-shimmer h-4 w-28 rounded" />
                    <div className="sk-shimmer h-3 w-36 rounded" />
                  </div>
                </div>
              </div>
            </div>
            {isAdmin ? (
              <div className="space-y-6">
                <div className="panel space-y-2.5 p-4 sm:p-5">
                  <div className="sk-shimmer h-3 w-20 rounded" />
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div key={i} className="sk-shimmer h-4 w-full rounded" />
                  ))}
                </div>
                <div className="panel space-y-2.5 p-4 sm:p-5">
                  <div className="sk-shimmer h-3 w-28 rounded" />
                  <div className="sk-shimmer h-5 w-2/3 rounded" />
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </>
    );
  }

  if (recordingQuery.error || !recording) {
    return (
      <>
        <Topbar
          title={tr("page.recording.title")}
          subtitle={vi ? "Thông tin bản ghi" : "Recording details"}
        />
        <div className="page-container">
          <div className="panel">
            <LoadError error={recordingQuery.error} onRetry={() => void recordingQuery.refetch()} />
          </div>
        </div>
      </>
    );
  }

  const segmented = isSegmented(recording);
  const deleting = isDeleting(recording);
  const displayTitle = formatRecordingTitle({ recording, session, target, lang });

  return (
    <>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={tr("page.recording.deleteTitle")}
        description={tr("page.recording.deleteDescription")}
        confirmLabel={tr("page.recording.deleteConfirm")}
        destructive
        loading={busy === "delete"}
        onConfirm={() => void remove()}
      />
      {deleteProgress ? (
        <div className="px-4 pt-4 sm:px-6">
          <div className="panel p-4">
            <DeleteProgressBar progress={deleteProgress} />
          </div>
        </div>
      ) : null}
      <Topbar
        title={tr("page.recording.title")}
        subtitle={
          showAdminUi
            ? `${recording.format} · ${recording.storage_tier} · ${recording.id}`
            : undefined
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
                  ? `Đang xem bản ghi thuộc tài khoản ${inspectEmail || inspectUserId} (Chế độ chỉ đọc — nút xoá đã ẩn).`
                  : `Inspecting recording for ${inspectEmail || inspectUserId} (Read-only mode — delete hidden).`}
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

        <div className="flex flex-wrap items-center justify-between gap-2">
          {inspectUserId ? (
            <Link
              to="/users/$id"
              params={{ id: inspectUserId }}
              search={{
                tab: "recordings",
                ...(isUserPreview ? { preview: "user" } : {}),
              }}
              className="touch-44 inline-flex min-h-[44px] items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground lg:min-h-7"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />{" "}
              {vi
                ? `Quay lại không gian của ${inspectEmail || "người dùng"}`
                : `Back to ${inspectEmail || "user"}'s workspace`}
            </Link>
          ) : (
            <Link
              to="/recordings"
              className="touch-44 inline-flex min-h-[44px] items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground lg:min-h-7"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> {tr("page.recording.all")}
            </Link>
          )}
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {segmented ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="touch-44"
                onClick={startExport}
                disabled={busy !== null}
                title={
                  !canExportMp4
                    ? billingVisible
                      ? vi
                        ? "Yêu cầu gói Pro trở lên"
                        : "Requires Pro plan or higher"
                      : isPlanExpired
                        ? vi
                          ? "Thời gian dùng thử 7 ngày đã hết hạn"
                          : "7-day free trial expired"
                        : vi
                          ? "Tính năng đang tạm khóa"
                          : "Feature currently locked"
                    : undefined
                }
              >
                {busy === "export" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : !canExportMp4 ? (
                  <Lock className="h-3.5 w-3.5 text-warn" aria-hidden="true" />
                ) : (
                  <FileVideo className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{tr("common.export")}</span>
                {!canExportMp4 && billingVisible ? (
                  <span className="rounded bg-warn/15 px-1 py-0.5 font-mono text-[9px] font-semibold text-warn">
                    PRO
                  </span>
                ) : null}
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="touch-44"
                onClick={() => void startDirectDownload()}
                disabled={busy !== null}
                title={
                  !canExportMp4
                    ? billingVisible
                      ? vi
                        ? "Yêu cầu gói Pro trở lên"
                        : "Requires Pro plan or higher"
                      : isPlanExpired
                        ? vi
                          ? "Thời gian dùng thử 7 ngày đã hết hạn"
                          : "7-day free trial expired"
                        : vi
                          ? "Tính năng đang tạm khóa"
                          : "Feature currently locked"
                    : undefined
                }
              >
                {busy === "download" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : !canExportMp4 ? (
                  <Lock className="h-3.5 w-3.5 text-warn" aria-hidden="true" />
                ) : (
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{vi ? "Tải xuống" : "Download"}</span>
                {!canExportMp4 && billingVisible ? (
                  <span className="rounded bg-warn/15 px-1 py-0.5 font-mono text-[9px] font-semibold text-warn">
                    PRO
                  </span>
                ) : null}
              </Button>
            )}
            {!inspectUserId ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="touch-44 border-destructive/40 text-destructive hover:bg-destructive/10"
                onClick={() => setConfirmOpen(true)}
                disabled={busy !== null}
              >
                {busy === "delete" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{tr("common.delete")}</span>
              </Button>
            ) : null}
          </div>
        </div>

        {actionErrorInfo ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3"
          >
            <div className="text-xs font-medium text-destructive">{actionErrorInfo.title}</div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              {actionErrorInfo.message}
            </div>
          </div>
        ) : null}

        {exportJob ? (
          <ExportJobPanel
            job={exportJob}
            durationMs={exportDurationMs}
            isAdmin={showAdminUi}
            onCancel={cancelExport}
            onDownloadAgain={() => {
              downloadedJobRef.current = null;
              finishExport(exportJob);
            }}
          />
        ) : null}

        {deleting ? (
          <div
            role="status"
            aria-live="polite"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3"
          >
            <div className="font-mono text-[11px] font-medium text-destructive">
              {vi ? "Đang xoá bản ghi…" : "Deleting recording…"}
            </div>
            <div
              role="progressbar"
              aria-label={vi ? "Tiến trình xoá bản ghi" : "Recording delete progress"}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(deleteProgressPercent(recording))}
              className="mt-2 h-1.5 overflow-hidden rounded-full bg-background"
            >
              <div
                className="h-full origin-left bg-destructive transition-transform duration-300"
                style={{
                  transform: `scaleX(${Math.min(1, Math.max(0, deleteProgressPercent(recording) / 100))})`,
                }}
              />
            </div>
            <div className="mt-1 font-mono text-[11px] tabular-nums text-muted-foreground">
              {showAdminUi ? (
                <>
                  {recording.delete_progress_done}/{recording.delete_progress_total}
                  {recording.delete_error ? ` · ${recording.delete_error}` : ""}
                </>
              ) : (
                <>{Math.round(deleteProgressPercent(recording))}%</>
              )}
            </div>
          </div>
        ) : null}

        <div
          className={
            showAdminUi
              ? "sk-fade-in grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"
              : "sk-fade-in mx-auto w-full max-w-5xl"
          }
        >
          <section className="panel overflow-hidden">
            <RecordingPlayer
              recordingId={recording.id}
              initialSource={playbackQuery.data ?? null}
              initialSourcePending={playbackQuery.isPending && playbackQuery.data === undefined}
              poster={recording.thumbnail_url ?? null}
              storyboardUrl={segmented ? recordingsRepository.urls.storyboard(recording.id) : null}
              title={displayTitle}
              artist={target ? target.display_name || `@${target.username}` : undefined}
              isAdmin={showAdminUi}
              onDurationResolved={(dur) => {
                if (Number.isFinite(dur) && dur > 0) {
                  setResolvedDurationById({ id, value: Math.round(dur) });
                }
              }}
            />
            <div className="space-y-4 border-t border-border p-4 sm:p-5">
              <div className="min-w-0">
                <h2 className="break-words text-base font-semibold leading-snug sm:text-lg">
                  {displayTitle}
                </h2>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums text-muted-foreground">
                  <span>{fmtAgo(recording.created_at)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{fmtDuration(displayDurationSeconds)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{fmtBytes(recording.file_size_bytes)}</span>
                  {!showAdminUi && recording.resolution ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{recording.resolution}</span>
                    </>
                  ) : null}
                </div>
              </div>
              {target ? (
                <Link
                  to="/targets/$id"
                  params={{ id: target.id }}
                  search={
                    (inspectUserId
                      ? {
                          inspectUser: inspectUserId,
                          ...(inspectEmail ? { inspectEmail } : {}),
                          ...(isUserPreview ? { preview: "user" } : {}),
                        }
                      : undefined) as never
                  }
                  className="flex min-w-0 items-center gap-3 border-t border-border/70 pt-4 hover:text-primary"
                >
                  <TargetAvatar
                    username={target.username}
                    displayName={target.display_name}
                    avatarUrl={target.avatar_url}
                    live={target.is_live}
                    size={40}
                  />
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">
                      {target.display_name || `@${target.username}`}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                      <PlatformDot platform={target.platform} />
                      <span>@{target.username}</span>
                    </div>
                  </div>
                </Link>
              ) : null}
              {showAdminUi ? (
                <details className="border-t border-border/70 pt-3">
                  <summary className="cursor-pointer data-label hover:text-foreground">
                    storage_key
                  </summary>
                  <div className="mt-2 break-all font-mono text-xs">{recording.storage_key}</div>
                </details>
              ) : null}
            </div>
          </section>

          {showAdminUi ? (
            <RecordingMetadataSidebar
              recording={recording}
              displayDurationSeconds={displayDurationSeconds}
              session={session}
            />
          ) : null}
        </div>
      </div>
    </>
  );
}
