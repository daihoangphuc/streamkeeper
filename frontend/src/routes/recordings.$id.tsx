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
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import { Topbar } from "@/components/app-shell";
import { AdSlot } from "@/components/ads/ad-slot";
import { PlatformDot } from "@/components/badges";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/load-error";
import { ExportJobPanel } from "@/components/recordings/recording-export-panel";
import { RecordingMetadataSidebar } from "@/components/recordings/recording-metadata-sidebar";
import { TargetRecordingsList } from "@/components/recordings/target-recordings-list";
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
import { getGlobalQueryClient, invalidateLiveQueries, qk } from "@/lib/queries";
import { patchRecordingInCache, removeRecordingsFromCache } from "@/lib/live-cache-patch";
import {
  deleteProgressPercent,
  formatRecordingTitle,
  isDeleting,
  isSegmented,
} from "@/lib/recording-display";
import { recordingsRepository } from "@/lib/repositories/recordings";
import { sessionsRepository } from "@/lib/repositories/sessions";
import { targetsRepository } from "@/lib/repositories/targets";
import { useAdConsent } from "@/lib/ad-consent";
import { hasRecentExportGatePass, resolveAdRenderPlan } from "@/lib/ads-config";
import { useAdsConfig } from "@/lib/use-ads-config";
import { useBillingVisibility } from "@/lib/use-billing-visibility";
import { useCurrentUser } from "@/lib/use-current-user";

const LazyFreeRenewalDialog = lazy(() =>
  import("@/components/free-renewal-dialog").then((m) => ({ default: m.FreeRenewalDialog })),
);
const LazySupportActionGateDialog = lazy(() =>
  import("@/components/ads/support-action-gate-dialog").then((m) => ({
    default: m.SupportActionGateDialog,
  })),
);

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

const EMPTY_RECORDINGS: RecordingOut[] = [];

type CachedRecording = {
  recording: RecordingOut;
  /**
   * When the source list query last fetched (epoch ms), 0 when unknown.
   * RecordingOut has no updated_at field, so the list fetch time is the
   * honest freshness stamp for A-P4 (initialDataUpdatedAt).
   */
  dataUpdatedAt: number;
};

function findCachedRecording(recordingId: string): CachedRecording | undefined {
  const qc = getGlobalQueryClient();
  if (!qc) return undefined;
  const wrap = (
    queryKey: readonly unknown[],
    recording: RecordingOut | undefined,
  ): CachedRecording | undefined =>
    recording
      ? { recording, dataUpdatedAt: qc.getQueryState(queryKey)?.dataUpdatedAt ?? 0 }
      : undefined;
  for (const [queryKey, data] of qc.getQueriesData<{
    recordings?: RecordingOut[];
    rows?: Array<{ recording?: RecordingOut }>;
  }>({
    queryKey: ["recordings-page"],
  })) {
    const hit = wrap(
      queryKey,
      data?.recordings?.find((item) => item?.id === recordingId) ??
        data?.rows?.find((item) => item?.recording?.id === recordingId)?.recording,
    );
    if (hit) return hit;
  }
  for (const [queryKey, data] of qc.getQueriesData<{ rows?: RecordingOut[] }>({
    queryKey: ["target-recordings-page"],
  })) {
    const hit = wrap(
      queryKey,
      data?.rows?.find((item) => item?.id === recordingId),
    );
    if (hit) return hit;
  }
  for (const [queryKey, data] of qc.getQueriesData<RecordingOut[]>({
    queryKey: ["target-recordings-sidebar"],
  })) {
    if (Array.isArray(data)) {
      const hit = wrap(
        queryKey,
        data.find((item) => item?.id === recordingId),
      );
      if (hit) return hit;
    }
  }
  for (const [queryKey, data] of qc.getQueriesData<RecordingOut[]>({
    queryKey: ["recordings"],
  })) {
    if (Array.isArray(data)) {
      const hit = wrap(
        queryKey,
        data.find((item) => item?.id === recordingId),
      );
      if (hit) return hit;
    }
  }
  for (const [queryKey, data] of qc.getQueriesData<{ recordings?: RecordingOut[] }>({
    queryKey: ["overview"],
  })) {
    const hit = wrap(
      queryKey,
      data?.recordings?.find((item) => item?.id === recordingId),
    );
    if (hit) return hit;
  }
  return undefined;
}

function RecordingDetail() {
  const tr = useT();
  const lang = useLang();
  const { canExportMp4, isAdmin, isPlanExpired, freeCheckinEnabled, planTier } = useCurrentUser();
  const { billingVisible } = useBillingVisibility();
  const adsConfig = useAdsConfig();
  const adConsent = useAdConsent();
  const { id } = Route.useParams();
  const routeSearch = Route.useSearch();
  const routeNavigate = Route.useNavigate();
  const navigate = useNavigate();
  const inspectUserId = isAdmin ? (routeSearch.inspectUser ?? null) : null;
  const inspectEmail = isAdmin ? (routeSearch.inspectEmail ?? null) : null;
  const isUserPreview = Boolean(inspectUserId && routeSearch.preview === "user");
  const showAdminUi = isAdmin && !isUserPreview;
  const isAdFreeUser =
    showAdminUi ||
    (!isUserPreview && (planTier === "pro" || planTier === "studio" || planTier === "unlimited"));

  useEffect(() => {
    preloadHlsModule();
  }, []);

  // Snapshot the list-cache entry once per recording id so initialData and
  // its freshness stamp always describe the same fetch.
  const cachedRecording = useMemo(() => findCachedRecording(id), [id]);
  const recordingQuery = useQuery<RecordingOut, Error>({
    queryKey: qk.recording(id),
    queryFn: () => recordingsRepository.get(id, { priority: "high" }),
    initialData: () => cachedRecording?.recording,
    // A-P4: stamp initialData with the source list's real fetch time instead
    // of 0, so clicking through from a fresh list (< staleTime) no longer
    // triggers a redundant background GET /recordings/{id}. Unknown stamp
    // (0) keeps the old always-refetch behaviour.
    initialDataUpdatedAt: () => cachedRecording?.dataUpdatedAt,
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
  const playbackQuery = useQuery<{ url: string; format?: string; qoe_sample_rate?: number } | null>(
    {
      queryKey: qk.playback(id),
      queryFn: () => {
        const startSeconds = getResumeSeconds(getWatchProgress(id)) ?? undefined;
        return recordingsRepository
          .playback(id, { ...(startSeconds ? { startSeconds } : {}), priority: "high" })
          .catch(() => null);
      },
      staleTime: 30 * 60 * 1000,
      gcTime: 60 * 60 * 1000,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  );

  const [resolvedDurationById, setResolvedDurationById] = useState<{
    id: string;
    value: number;
  } | null>(null);
  const resolvedDuration = resolvedDurationById?.id === id ? resolvedDurationById.value : null;
  const handleDurationResolved = useCallback(
    (dur: number) => {
      if (!Number.isFinite(dur) || dur <= 0) return;
      const rounded = Math.round(dur);
      setResolvedDurationById((prev) =>
        prev?.id === id && prev.value === rounded ? prev : { id, value: rounded },
      );
    },
    [id],
  );

  const initialLoading = recordingQuery.isPending && recordingQuery.data === undefined;

  const [busy, setBusy] = useState<"delete" | "export" | "download" | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [renewDialogOpen, setRenewDialogOpen] = useState(false);
  const [exportGateAction, setExportGateAction] = useState<"export" | "download" | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);

  const hasExportGateAd = useMemo(
    () =>
      !showAdminUi &&
      !billingVisible &&
      resolveAdRenderPlan("action_gate", adsConfig, adConsent, false).kind !== "none",
    [showAdminUi, billingVisible, adsConfig, adConsent],
  );
  const exportGateSeconds = hasExportGateAd && adsConfig ? adsConfig.exportGateSeconds : 0;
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

  // Switching recordings in-app keeps this route component mounted (public
  // shell); reset per-recording export/action state so it never carries over
  // to the next recording (finding 12).
  useEffect(() => {
    clientExportAbortRef.current?.abort();
    clientExportAbortRef.current = null;
    if (clientBlobUrlRef.current) {
      URL.revokeObjectURL(clientBlobUrlRef.current);
      clientBlobUrlRef.current = null;
    }
    downloadedJobRef.current = null;
    exportStartedAtRef.current = null;
    setExportJob(null);
    setExportDurationMs(null);
    setExportGateAction(null);
    setBusy(null);
    setActionError(null);
    setConfirmOpen(false);
  }, [id]);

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
            .get(sessionId, {
              ...(inspectUserId ? { scope: "all" as const } : {}),
              priority: "low",
            })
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
            .get(targetId, {
              ...(inspectUserId ? { userId: inspectUserId } : {}),
              priority: "low",
            })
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

  const targetRecordingsQuery = useQuery<RecordingOut[], Error>({
    queryKey: qk.targetRecordingsSidebar(targetId ?? "", inspectUserId ?? undefined),
    queryFn: () =>
      targetId
        ? recordingsRepository.list({
            target_id: targetId,
            limit: 31,
            user_id: inspectUserId ?? undefined,
            // Sidebar must not compete with manifest/first segment (A-P7).
            priority: "low",
          })
        : Promise.resolve([]),
    enabled: Boolean(targetId),
    staleTime: 60_000,
    gcTime: 600_000,
    placeholderData: (prev) => prev,
    refetchOnWindowFocus: false,
  });
  const targetRecordingsRaw = targetRecordingsQuery.data ?? EMPTY_RECORDINGS;
  const hasMoreTargetRecordings = targetRecordingsRaw.length > 30;
  const targetRecordings = useMemo(
    () => (hasMoreTargetRecordings ? targetRecordingsRaw.slice(0, 30) : targetRecordingsRaw),
    [hasMoreTargetRecordings, targetRecordingsRaw],
  );

  const deleteProgress = useDeleteProgress(id);

  async function remove() {
    if (!recording || busy !== null) return;
    setBusy("delete");
    setActionError(null);
    try {
      await recordingsRepository.remove(recording.id);
      const qc = getGlobalQueryClient();
      if (isAdmin) {
        patchRecordingInCache(qc, recording.id, { state: "deleting" });
      } else {
        removeRecordingsFromCache(qc, [recording.id]);
      }
      invalidateLiveQueries(["overview-recordings", "overview-storage"]);
      toast.success(
        isAdmin ? "Delete request accepted (202 accepted)" : tr("recording.deletedToast"),
        isAdmin
          ? {
              description:
                "Backend is processing asynchronously; state will transition to deleting.",
            }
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
    toast.success(tr("recording.mp4ReadyToast"), {
      description: tr("recording.mp4ReadyDesc"),
    });
  }

  function showExportUpgradeToast() {
    if (!billingVisible) {
      if (isPlanExpired && freeCheckinEnabled) {
        setRenewDialogOpen(true);
        return;
      }
      toast.info(
        isPlanExpired ? tr("recording.exportTrialExpiredToast") : tr("recording.exportLockedToast"),
      );
      return;
    }
    toast.info(tr("recording.exportProRequiredToast"), {
      action: {
        label: tr("targetDialog.viewPricing"),
        onClick: () => {
          void navigate({ to: "/pricing" });
        },
      },
    });
  }

  async function runDirectDownload() {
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

  function startDirectDownload() {
    if (!recording || busy !== null) return;
    if (!canExportMp4) {
      showExportUpgradeToast();
      return;
    }
    if (hasExportGateAd && exportGateSeconds > 0 && !hasRecentExportGatePass()) {
      setExportGateAction("download");
      return;
    }
    void runDirectDownload();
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

  function startExport() {
    if (!recording || busy !== null) return;
    if (!canExportMp4) {
      showExportUpgradeToast();
      return;
    }
    if (hasExportGateAd && exportGateSeconds > 0 && !hasRecentExportGatePass()) {
      setExportGateAction("export");
      return;
    }
    void runExport();
  }

  async function runExport() {
    if (!recording || busy !== null) return;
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
            toast.success(tr("recording.mp4SavedDiskToast"), {
              description: tr("recording.mp4SavedDiskDesc"),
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
      toast.info(isAdmin ? "Browser MP4 remux cancelled" : tr("recording.exportCancelledToast"));
      return;
    }
    try {
      await recordingsRepository.cancelExportJob(jid);
      setExportJob((prev) => (prev ? { ...prev, state: "failed", error: "cancelled" } : null));
      toast.info(
        isAdmin ? "Export job cancelled" : tr("recording.exportCancelledToast"),
        isAdmin ? { description: "Queued job has been removed from the queue." } : undefined,
      );
    } catch (err) {
      const status = (err as { status?: number })?.status;
      const info = describeApiError(err);
      toast.error(
        isAdmin
          ? status === 409
            ? "Job is remuxing and cannot be cancelled"
            : info.title
          : status === 409
            ? tr("recording.exportFinalizingTitle")
            : info.title,
        {
          description: isAdmin
            ? status === 409
              ? "ffmpeg -c copy takes only a few more seconds, please wait."
              : info.message
            : status === 409
              ? tr("recording.exportFinalizingDesc")
              : info.message,
        },
      );
    }
  }

  const jobId = exportJob?.job_id ?? null;
  const exportCtxRef = useRef({ tr, isAdmin, finishExport });
  useEffect(() => {
    exportCtxRef.current = { tr, isAdmin, finishExport };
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
      const { tr: tFn, finishExport: completeExport } = exportCtxRef.current;
      if (Date.now() - startedAt > MAX_POLL_MS) {
        window.clearInterval(timer);
        if (!cancelled) {
          toast.error(tFn("recording.exportTimeoutTitle"), {
            description: tFn("recording.exportTimeoutDesc"),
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
            toast.error(ctx.tr("recording.exportFailedTitle"), {
              description: ctx.isAdmin
                ? (next.error ?? "ffmpeg failed to produce the MP4 file.")
                : ctx.tr("recording.exportFailedUserDesc"),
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
                ? { ...prev, state: "failed", error: "Job does not exist or has expired." }
                : null,
            );
            toast.error(ctx.tr("recording.exportTrackFailedTitle"), {
              description: ctx.isAdmin
                ? "Export job does not exist or has expired on the server."
                : ctx.tr("recording.exportExpiredUserDesc"),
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

  // A-P3: the player mounts as soon as the route renders (and starts loading
  // the moment the playback URL resolves) instead of waiting for the
  // recording detail query. Detail loads in parallel and only fills in the
  // surrounding chrome (title, poster, storyboard, sidebar, actions).
  // The player element below keeps a stable position in this single render
  // tree across pending -> loaded -> detail-error transitions, so React
  // never remounts it (a remount would refetch manifest/segments).
  const detailPending = initialLoading;
  const detailFailed = Boolean(recordingQuery.error) && !recording;

  // Full-page error only when playback also failed: if the signed playback
  // URL resolved, the user is authorized and the player works, so a detail
  // failure degrades to an inline error under the player instead of
  // unmounting it. While playback is still pending we keep the shell.
  if (detailFailed && !playbackQuery.data && !playbackQuery.isPending) {
    return (
      <>
        <Topbar title={tr("page.recording.title")} subtitle={tr("recording.detailsSubtitle")} />
        <div className="page-container">
          <div className="panel">
            <LoadError error={recordingQuery.error} onRetry={() => void recordingQuery.refetch()} />
          </div>
        </div>
      </>
    );
  }

  const segmented = recording ? isSegmented(recording) : false;
  const deleting = recording ? isDeleting(recording) : false;
  const displayTitle = recording
    ? formatRecordingTitle({ recording, session, target, lang })
    : tr("page.recording.title");
  // While detail is pending, reserve the sidebar column (skeleton) so the
  // player does not resize when the sidebar arrives.
  const hasSidebar = showAdminUi || Boolean(targetId) || detailPending;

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
      <Topbar
        title={tr("page.recording.title")}
        subtitle={
          showAdminUi && recording
            ? `${recording.format} · ${recording.storage_tier} · ${recording.id}`
            : detailPending
              ? tr("page.recording.loading")
              : undefined
        }
      />

      <div className="page-container">
        {deleteProgress ? (
          <div className="panel p-4">
            <DeleteProgressBar progress={deleteProgress} />
          </div>
        ) : null}
        {inspectUserId ? (
          <section
            role="status"
            className="panel flex flex-wrap items-center justify-between gap-3 border-warn/40 bg-warn/10 px-4 py-3 text-xs"
          >
            <div className="flex items-center gap-2 text-foreground">
              <Eye className="h-4 w-4 shrink-0 text-warn" aria-hidden="true" />
              <span>
                {`Inspecting recording for ${inspectEmail || inspectUserId} (Read-only mode — delete hidden).`}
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
              <ArrowLeft className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />{" "}
              {`Back to ${inspectEmail || "user"}'s workspace`}
            </Link>
          ) : (
            <Link
              to="/recordings"
              className="touch-44 inline-flex min-h-[44px] items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground lg:min-h-7"
            >
              <ArrowLeft className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />{" "}
              {tr("page.recording.all")}
            </Link>
          )}
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {recording ? (
              <>
                {segmented ? (
                  <Button
                    type="button"
                    size="sm"
                    variant={canExportMp4 ? "default" : "outline"}
                    className="touch-44"
                    onClick={startExport}
                    disabled={busy !== null}
                    title={
                      !canExportMp4
                        ? billingVisible
                          ? tr("recording.requiresProTitle")
                          : isPlanExpired
                            ? tr("recording.trialExpiredTitle")
                            : tr("recording.featureLockedTitle")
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
                    size="sm"
                    variant={canExportMp4 ? "default" : "outline"}
                    className="touch-44"
                    onClick={startDirectDownload}
                    disabled={busy !== null}
                    title={
                      !canExportMp4
                        ? billingVisible
                          ? tr("recording.requiresProTitle")
                          : isPlanExpired
                            ? tr("recording.trialExpiredTitle")
                            : tr("recording.featureLockedTitle")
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
                    <span>{tr("common.download")}</span>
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
                    size="sm"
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
              </>
            ) : detailPending ? (
              <>
                <div className="sk-shimmer h-9 w-24 rounded-md lg:h-7" />
                <div className="sk-shimmer h-9 w-16 rounded-md lg:h-7" />
              </>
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

        {deleting && recording ? (
          <div
            role="status"
            aria-live="polite"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3"
          >
            <div className="font-mono text-[11px] font-medium text-destructive">
              {tr("recording.deletingLabel")}
            </div>
            <div
              role="progressbar"
              aria-label={tr("recording.deleteProgressAria")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(deleteProgressPercent(recording))}
              className="mt-2 h-1.5 overflow-hidden rounded-full bg-background"
            >
              <div
                className="h-full origin-left bg-destructive transition-transform duration-300 rtl:origin-right"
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
            hasSidebar
              ? "grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(320px,1fr)]"
              : "mx-auto w-full max-w-5xl"
          }
        >
          <section className="panel overflow-hidden">
            <RecordingPlayer
              recordingId={id}
              initialSource={playbackQuery.data ?? null}
              initialSourcePending={playbackQuery.isPending && playbackQuery.data === undefined}
              poster={recording?.thumbnail_url ?? null}
              storyboardUrl={segmented ? recordingsRepository.urls.storyboard(id) : null}
              title={displayTitle}
              artist={target ? target.display_name || `@${target.username}` : undefined}
              isAdmin={showAdminUi}
              adFree={isAdFreeUser}
              billingVisible={billingVisible}
              onDurationResolved={handleDurationResolved}
            />
            <div className="space-y-4 border-t border-border-subtle p-4 sm:p-5">
              {recording ? (
                <>
                  <div className="min-w-0">
                    <h2 className="font-display break-words text-lg font-bold leading-snug tracking-[-0.02em] sm:text-xl">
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
                        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                          <PlatformDot platform={target.platform} />
                          <span dir="ltr" className="min-w-0 truncate">
                            @{target.username}
                          </span>
                        </div>
                      </div>
                    </Link>
                  ) : null}
                  {showAdminUi ? (
                    <details className="border-t border-border/70 pt-3">
                      <summary className="cursor-pointer data-label hover:text-foreground">
                        storage_key
                      </summary>
                      <div className="mt-2 break-all font-mono text-xs">
                        {recording.storage_key}
                      </div>
                    </details>
                  ) : null}
                </>
              ) : detailFailed ? (
                <LoadError
                  error={recordingQuery.error}
                  onRetry={() => void recordingQuery.refetch()}
                />
              ) : (
                <div className="space-y-3" aria-hidden="true">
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
              )}
            </div>
          </section>

          {hasSidebar ? (
            <aside className="space-y-4">
              {showAdminUi && recording ? (
                <RecordingMetadataSidebar
                  recording={recording}
                  displayDurationSeconds={displayDurationSeconds}
                  session={session}
                />
              ) : null}
              {targetId && recording ? (
                <TargetRecordingsList
                  target={target}
                  recordings={targetRecordings}
                  currentRecordingId={recording.id}
                  loading={
                    targetRecordingsQuery.isPending && targetRecordingsQuery.data === undefined
                  }
                  hasMore={hasMoreTargetRecordings}
                  inspectUserId={inspectUserId}
                  inspectEmail={inspectEmail}
                  isUserPreview={isUserPreview}
                />
              ) : null}
              {detailPending ? (
                <div className="panel space-y-2.5 p-3.5" aria-hidden="true">
                  <div className="sk-shimmer h-4 w-36 rounded" />
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="flex gap-2.5">
                      <div className="sk-shimmer aspect-video w-28 shrink-0 rounded-md" />
                      <div className="flex-1 space-y-1.5 py-0.5">
                        <div className="sk-shimmer h-3.5 w-5/6 rounded" />
                        <div className="sk-shimmer h-3 w-2/3 rounded" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
            </aside>
          ) : null}
        </div>

        {recording && !showAdminUi ? (
          <div className={hasSidebar ? "w-full" : "mx-auto w-full max-w-5xl"}>
            <AdSlot placement="player_below" hidden={showAdminUi} />
          </div>
        ) : null}
      </div>

      {renewDialogOpen ? (
        <Suspense fallback={null}>
          <LazyFreeRenewalDialog open={renewDialogOpen} onOpenChange={setRenewDialogOpen} />
        </Suspense>
      ) : null}

      {exportGateAction ? (
        <Suspense fallback={null}>
          <LazySupportActionGateDialog
            open={Boolean(exportGateAction)}
            onOpenChange={(next) => {
              if (!next) setExportGateAction(null);
            }}
            countdownSeconds={exportGateSeconds}
            onProceed={() => {
              const action = exportGateAction;
              setExportGateAction(null);
              if (action === "download") {
                void runDirectDownload();
              } else if (action === "export") {
                void runExport();
              }
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}
