import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Download, FileVideo, Loader2, Trash2 } from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { PlatformDot, StatusPill } from "@/components/badges";
import { toast } from "sonner";
import { LoadError } from "@/components/load-error";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { RecordingPlayer } from "@/components/video-player";
import { TargetAvatar } from "@/components/target-avatar";
import { DeleteProgressBar } from "@/components/upload-progress";
import { useDeleteProgress } from "@/hooks/use-live-events";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { apiUrl, describeApiError } from "@/lib/api-client";
import type { ExportJobOut, RecordingOut, SessionOut, TargetOut } from "@/lib/api-types";
import { recordingsRepository, sessionsRepository, targetsRepository } from "@/lib/repositories";
import { qk, useRepoQuery } from "@/lib/queries";
import {
  deleteProgressPercent,
  isDeleting,
  isSegmented,
  storageKeyLabel,
} from "@/lib/recording-display";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";

export const Route = createFileRoute("/recordings/$id")({
  head: () => ({
    meta: [{ title: "Recording — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: RecordingDetail,
});

function RecordingDetail() {
  const tr = useT();
  const { id } = Route.useParams();
  const navigate = useNavigate();

  const recordingState = useRepoQuery<RecordingOut>(qk.recording(id), () =>
    recordingsRepository.get(id),
  );
  const playbackQuery = useQuery<{ url: string; format?: string } | null>({
    queryKey: qk.playback(id),
    queryFn: () => recordingsRepository.playback(id).catch(() => null),
    staleTime: 30 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const [resolvedDuration, setResolvedDuration] = useState<number | null>(null);
  useEffect(() => {
    setResolvedDuration(null);
  }, [id]);

  const initialLoading =
    recordingState.initialLoading || (playbackQuery.isPending && playbackQuery.data === undefined);

  const [busy, setBusy] = useState<"delete" | "export" | "download" | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const actionErrorInfo = actionError ? describeApiError(actionError) : null;
  const [exportJob, setExportJob] = useState<ExportJobOut | null>(null);
  // Chi bam nut tai ve MOT lan cho moi job, du effect co chay lai.
  const downloadedJobRef = useRef<string | null>(null);
  // Do Export Duration (TASK 2 checklist): tu luc bam Export den done.
  const exportStartedAtRef = useRef<number | null>(null);
  const [exportDurationMs, setExportDurationMs] = useState<number | null>(null);

  const recording = recordingState.data;
  const displayDurationSeconds =
    recording &&
    resolvedDuration !== null &&
    Math.abs(resolvedDuration - (recording.duration_seconds ?? 0)) > 10
      ? resolvedDuration
      : recording?.duration_seconds;
  const [session, setSession] = useState<SessionOut | null>(null);
  const [target, setTarget] = useState<TargetOut | null>(null);
  const sessionId = recording?.session_id ?? null;

  useEffect(() => {
    let cancelled = false;
    setSession(null);
    setTarget(null);
    if (!sessionId) return;

    void (async () => {
      try {
        const loadedSession = await sessionsRepository.get(sessionId);
        if (cancelled) return;
        setSession(loadedSession);
        if (!loadedSession) return;
        const loadedTarget = await targetsRepository.get(loadedSession.target_id);
        if (!cancelled) setTarget(loadedTarget);
      } catch {
        // Parent metadata is secondary; it must not delay or blank playback.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [sessionId]);
  // Tien trinh xoa (SSE recording.delete_progress) — truoc day FE khong ve gi.
  const deleteProgress = useDeleteProgress(id);

  async function remove() {
    if (!recording || busy !== null) return;
    setBusy("delete");
    setActionError(null);
    try {
      await recordingsRepository.remove(recording.id);
      toast.success("Đã nhận yêu cầu xoá (202 accepted)", {
        description: "Backend xử lý bất đồng bộ; trạng thái sẽ chuyển sang deleting.",
      });
      setConfirmOpen(false);
      void navigate({ to: "/recordings" });
    } catch (err) {
      setActionError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
      setBusy(null);
    }
  }

  /**
   * Bam Download cho job da xong.
   *
   * `download_url` la link DA KY (`?job_id=&exp=&sig=`) nen the <a> tai truc
   * tiep duoc, khong can header X-API-Key.
   */
  function finishExport(job: ExportJobOut) {
    if (!job.download_url || downloadedJobRef.current === job.job_id) return;
    downloadedJobRef.current = job.job_id;
    if (exportStartedAtRef.current) {
      setExportDurationMs(Date.now() - exportStartedAtRef.current);
    }
    const a = document.createElement("a");
    a.href = apiUrl(job.download_url);
    a.rel = "noopener";
    a.download = `${job.job_id}.mp4`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast.success("File MP4 đã sẵn sàng", { description: "Trình duyệt đang tải file về." });
  }

  async function startDirectDownload() {
    if (!recording || busy !== null) return;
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

  /**
   * Export KHONG THE tai ve ngay luc bam: recording HLS gom hang tram segment
   * nam tren Telegram, backend phai keo het ve dia roi ffmpeg remux thanh MP4.
   * Vi vay `POST /export-jobs` tra ve 202 + job_id, va FE phai theo doi job roi
   * tu bam Download khi state === "done" — truoc day FE chi in job_id ra roi bo
   * mac, nen nguoi dung tuong la app treo.
   */
  async function startExport() {
    if (!recording || busy !== null) return;
    setBusy("export");
    setActionError(null);
    exportStartedAtRef.current = Date.now();
    setExportDurationMs(null);
    try {
      const created = await recordingsRepository.createExportJob(recording.id);
      // File con trong cache (200 + cached) -> POST khong kem download_url,
      // phai goi GET mot lan de lay link roi tai ngay.
      const job =
        created.state === "done" || created.cached
          ? await recordingsRepository.getExportJob(created.job_id)
          : created;
      setExportJob(job);
      if (job.state === "done") finishExport(job);
    } catch (err) {
      setActionError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
    } finally {
      setBusy(null);
    }
  }

  /** Huy job dang queued (BE 409 neu dang remux -> cu poll tiep). */
  async function cancelExport() {
    const jid = exportJob?.job_id;
    if (!jid) return;
    try {
      await recordingsRepository.cancelExportJob(jid);
      // Ma loi "cancelled" khop BE (export_jobs.cancel): exportPhaseLabel map
      // sang tieng Viet, poll sau reload van hien dung.
      setExportJob((prev) => (prev ? { ...prev, state: "failed", error: "cancelled" } : null));
      toast.info("Đã huỷ job export", { description: "Job queued đã được gỡ khỏi hàng đợi." });
    } catch (err) {
      const status = (err as { status?: number })?.status;
      const info = describeApiError(err);
      toast.error(status === 409 ? "Job đang remux, không huỷ được" : info.title, {
        description:
          status === 409 ? "ffmpeg -c copy chỉ mất vài giây nữa, vui lòng đợi thêm." : info.message,
      });
    }
  }

  // Poll job khi con queued/running. Dung lai ngay khi done/failed.
  // Deps chỉ [jobId]: state đổi mỗi 1.5s mà cho vào deps sẽ restart interval
  // liên tục (drift). Check terminal bên trong callback + trần 5 phút.
  // Tiet kiem pin/CPU: tab an (hidden) thi bo qua luot poll, quay lai poll ngay khi visible.
  const jobId = exportJob?.job_id ?? null;
  useEffect(() => {
    if (!jobId) return;
    // Job da terminal thi khong can interval (tranh poll thua sau khi Huy).
    if (exportJob?.state === "done" || exportJob?.state === "failed") return;
    let cancelled = false;
    let failCount = 0;
    const startedAt = Date.now();
    const MAX_POLL_MS = 5 * 60 * 1000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      if (Date.now() - startedAt > MAX_POLL_MS) {
        window.clearInterval(timer);
        if (!cancelled) {
          toast.error("Export quá lâu", {
            description: "Job vẫn chưa xong sau 5 phút, vui lòng thử lại.",
          });
        }
        return;
      }
      void (async () => {
        try {
          const next = await recordingsRepository.getExportJob(jobId);
          if (cancelled) return;
          failCount = 0;
          setExportJob(next);
          if (next.state === "done") {
            window.clearInterval(timer);
            finishExport(next);
          } else if (next.state === "failed") {
            window.clearInterval(timer);
            toast.error("Export thất bại", {
              description: next.error ?? "ffmpeg không tạo được file MP4.",
            });
          }
        } catch (err: unknown) {
          if (cancelled) return;
          failCount++;
          const status = (err as { status?: number })?.status;
          if (status === 404 || failCount > 8) {
            window.clearInterval(timer);
            setExportJob((prev) =>
              prev
                ? { ...prev, state: "failed", error: "Job không tồn tại hoặc đã hết hạn." }
                : null,
            );
            toast.error("Không thể theo dõi tiến trình xuất file", {
              description: "Job export không tồn tại hoặc đã hết hạn trên máy chủ.",
            });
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
          {/* Video player skeleton: hiển thị aspect-ratio đúng với shimmer effect */}
          <div className="panel overflow-hidden">
            <div className="relative aspect-video w-full overflow-hidden bg-black">
              <div className="absolute inset-0 animate-pulse bg-gradient-to-r from-muted/10 via-muted/30 to-muted/10" />
              <div className="absolute inset-0 grid place-items-center">
                <div className="flex items-center gap-2 rounded-full bg-background/80 px-4 py-2 font-mono text-xs text-muted-foreground backdrop-blur-sm">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Đang chuẩn bị trình phát…</span>
                </div>
              </div>
            </div>
          </div>
          <div className="panel h-40 animate-pulse bg-surface-2/40" />
        </div>
      </>
    );
  }

  if (recordingState.error || !recording) {
    return (
      <>
        <Topbar title={tr("page.recording.title")} subtitle="Thông tin bản ghi" />
        <div className="page-container">
          <div className="panel">
            <LoadError error={recordingState.error} onRetry={recordingState.refetch} />
          </div>
        </div>
      </>
    );
  }

  const segmented = isSegmented(recording);
  const deleting = isDeleting(recording);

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
        subtitle={`${recording.format} · ${recording.storage_tier} · ${recording.id}`}
        actions={
          // Mobile: icon-only + aria-label để topbar không bị xuống dòng.
          <div className="flex items-center gap-1.5 sm:gap-2">
            {/* Removed: a raw link to the playback endpoint. A plain browser
                navigation cannot send the X-API-Key header, so it always failed.
                Playback happens in <RecordingPlayer/> below, which fetches the
                signed URL through the authenticated api-client. */}
            {segmented ? (
              <Button
                size="sm"
                variant="outline"
                onClick={startExport}
                disabled={busy !== null}
                aria-label={tr("common.export")}
                title={tr("common.export")}
                className="touch-44"
              >
                {busy === "export" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <FileVideo className="h-3.5 w-3.5" />
                )}
                <span className="hidden sm:inline">{tr("common.export")}</span>
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void startDirectDownload()}
                disabled={busy !== null}
                aria-label="Download"
                title="Download"
                className="touch-44"
              >
                {busy === "download" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                <span className="hidden sm:inline">Download</span>
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setConfirmOpen(true)}
              disabled={busy !== null}
              aria-label={tr("common.delete")}
              title={tr("common.delete")}
              className="touch-44"
            >
              {busy === "delete" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              <span className="hidden sm:inline">{tr("common.delete")}</span>
            </Button>
          </div>
        }
      />

      <div className="page-container">
        <Link
          to="/recordings"
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> {tr("page.recording.all")}
        </Link>

        {actionErrorInfo ? (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3">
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
            onCancel={cancelExport}
            onDownloadAgain={() => {
              downloadedJobRef.current = null;
              finishExport(exportJob);
            }}
          />
        ) : null}

        {deleting ? (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3">
            <div className="font-mono text-[11px] uppercase tracking-wider text-destructive">
              deleting
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-background">
              <div
                className="h-full bg-destructive"
                style={{ width: `${deleteProgressPercent(recording)}%` }}
              />
            </div>
            <div className="mt-1 font-mono text-[11px] text-muted-foreground">
              {recording.delete_progress_done}/{recording.delete_progress_total}
              {recording.delete_error ? ` · ${recording.delete_error}` : ""}
            </div>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <section className="panel overflow-hidden">
            {/* Trinh phat that su: xin URL ky san qua /playback roi dua cho
                hls.js (HLS) hoac <video src> (MP4). */}
            <RecordingPlayer
              recordingId={recording.id}
              initialSource={playbackQuery.data ?? null}
              poster={recording.thumbnail_url ?? null}
              storyboardUrl={segmented ? recordingsRepository.urls.storyboard(recording.id) : null}
              title={storageKeyLabel(recording.storage_key)}
              artist={target ? target.display_name || `@${target.username}` : undefined}
              onDurationResolved={(dur) => {
                if (Number.isFinite(dur) && dur > 0) {
                  setResolvedDuration(Math.round(dur));
                }
              }}
            />
            <div className="space-y-4 border-t border-border p-5">
              <div>
                <h1 className="text-lg font-semibold leading-snug">
                  {storageKeyLabel(recording.storage_key)}
                </h1>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span>{fmtAgo(recording.created_at)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{fmtDuration(displayDurationSeconds)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{fmtBytes(recording.file_size_bytes)}</span>
                </div>
              </div>
              {target ? (
                <Link
                  to="/targets/$id"
                  params={{ id: target.id }}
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
                      <PlatformDot platform={target.platform} />@{target.username} ·{" "}
                      {target.platform}
                    </div>
                  </div>
                </Link>
              ) : null}
              <details className="border-t border-border/70 pt-3">
                <summary className="cursor-pointer data-label hover:text-foreground">
                  storage_key
                </summary>
                <div className="mt-2 break-all font-mono text-xs">{recording.storage_key}</div>
              </details>
            </div>
          </section>

          <div className="space-y-6">
            <section className="panel p-5">
              <div className="data-label">metadata</div>
              <dl className="mt-3 space-y-2 text-xs">
                <Field label="duration" value={fmtDuration(displayDurationSeconds)} />
                <Field label="file_size_bytes" value={fmtBytes(recording.file_size_bytes)} />
                <Field label="resolution" value={recording.resolution ?? "—"} />
                <Field label="video_codec" value={recording.video_codec ?? "—"} />
                <Field label="audio_codec" value={recording.audio_codec ?? "—"} />
                <Field label="format" value={recording.format} />
                <Field label="storage_tier" value={recording.storage_tier} />
                <Field label="state" value={recording.state} />
                <Field label="created_at" value={fmtAgo(recording.created_at)} />
              </dl>
            </section>

            <section className="panel p-5">
              <div className="data-label">recording session</div>
              {session ? (
                <div className="mt-4 space-y-2 text-xs">
                  <div className="flex items-center gap-2">
                    <StatusPill status={session.status} />
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {session.id}
                    </span>
                  </div>
                  {session.error_message ? (
                    <div className="font-mono text-[11px] text-destructive">
                      {session.error_message}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>
          </div>
        </div>
      </div>
    </>
  );
}

/** Nhan tieng Viet cho tung pha cua job export. */
function exportPhaseLabel(job: ExportJobOut): string {
  if (job.state === "failed") return job.error === "cancelled" ? "Đã huỷ" : "Thất bại";
  if (job.state === "done") return "Xong — đang tải về";
  if (job.phase === "downloading") {
    const total = job.download_total ?? 0;
    return total
      ? `Đang chuẩn bị dữ liệu video (${job.downloaded ?? 0}/${total})`
      : "Đang chuẩn bị dữ liệu video";
  }
  if (job.phase === "remuxing") return "Đang ghép MP4 (ffmpeg)";
  const queue = job.queue_position ?? 0;
  return queue > 0 ? `Đang chờ hàng đợi (vị trí ${queue})` : "Đang chờ hàng đợi";
}

/**
 * Tien do export MP4. Thay cho dong chu "queued" chet cung truoc day.
 */
function ExportJobPanel({
  job,
  durationMs,
  onCancel,
  onDownloadAgain,
}: {
  job: ExportJobOut;
  durationMs: number | null;
  onCancel: () => void;
  onDownloadAgain: () => void;
}) {
  const failed = job.state === "failed";
  const cancelled = failed && job.error === "cancelled";
  const running = job.state === "queued" || job.state === "running";
  const percent = Math.min(Math.max(job.percent ?? 0, 0), 100);
  return (
    <div
      className={`rounded-md border px-4 py-3 ${
        failed ? "border-destructive/30 bg-destructive/5" : "border-border bg-surface-2"
      }`}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="data-label">
          export mp4 · <span className="text-signal">{job.job_id.slice(0, 8)}</span>
        </div>
        <div className="flex items-center gap-3">
          <span className="font-mono text-[11px] text-muted-foreground">
            {failed ? "failed" : `${percent.toFixed(0)}%`}
          </span>
          {running && !cancelled ? (
            <Button size="sm" variant="ghost" onClick={onCancel}>
              Huỷ
            </Button>
          ) : null}
          {job.state === "done" ? (
            <Button size="sm" variant="outline" onClick={onDownloadAgain}>
              <Download className="h-3.5 w-3.5" /> Tải lại
            </Button>
          ) : null}
        </div>
      </div>
      {!failed ? (
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-background">
          <div
            className="h-full bg-primary transition-[width] duration-500"
            style={{ width: `${percent}%` }}
          />
        </div>
      ) : null}
      <div className="mt-1 font-mono text-[11px] text-muted-foreground">
        {exportPhaseLabel(job)}
        {failed && job.error && job.error !== "cancelled" ? ` · ${job.error}` : ""}
        {job.state === "done" && durationMs !== null
          ? ` · xong trong ${(durationMs / 1000).toFixed(1)}s`
          : ""}
      </div>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="font-mono text-[11px] text-muted-foreground">{label}</dt>
      <dd className="truncate font-mono text-[11px]">{value}</dd>
    </div>
  );
}
