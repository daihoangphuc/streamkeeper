import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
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
import { describeApiError } from "@/lib/api-client";
import type { RecordingOut, SessionOut, TargetOut } from "@/lib/api-types";
import { recordingsRepository, sessionsRepository, targetsRepository } from "@/lib/repositories";
import { useAsyncData } from "@/hooks/use-async-data";
import {
  deleteProgressPercent,
  isDeleting,
  isSegmented,
  storageKeyLabel,
} from "@/lib/recording-display";
import { Button } from "@/components/ui/button";

export const Route = createFileRoute("/recordings/$id")({
  head: () => ({
    meta: [{ title: "Recording — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: RecordingDetail,
});

type Bundle = { recording: RecordingOut; session: SessionOut | null; target: TargetOut | null };

function RecordingDetail() {
  const { id } = Route.useParams();
  const navigate = useNavigate();

  const state = useAsyncData<Bundle>(async () => {
    const recording = await recordingsRepository.get(id);
    let session: SessionOut | null = null;
    let target: TargetOut | null = null;
    try {
      session = await sessionsRepository.get(recording.session_id);
      if (session) target = await targetsRepository.get(session.target_id);
    } catch {
      // A missing parent session/target must not blank out the recording page.
    }
    return { recording, session, target };
  }, [id]);

  const [busy, setBusy] = useState<"delete" | "export" | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [exportJob, setExportJob] = useState<string | null>(null);

  const recording = state.data?.recording;
  const target = state.data?.target ?? null;
  const session = state.data?.session ?? null;
  // Tien trinh xoa (SSE recording.delete_progress) — truoc day FE khong ve gi.
  const deleteProgress = useDeleteProgress(id);

  async function remove() {
    if (!recording) return;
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
      toast.error(describeApiError(err).title, { description: describeApiError(err).message });
      setBusy(null);
    }
  }

  async function startExport() {
    if (!recording) return;
    setBusy("export");
    setActionError(null);
    try {
      const job = await recordingsRepository.createExportJob(recording.id);
      setExportJob(job.job_id);
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(null);
    }
  }

  if (state.initialLoading) {
    return (
      <>
        <Topbar title="Recording" subtitle="Loading…" />
        <div className="space-y-4 p-6">
          <div className="panel aspect-video animate-pulse bg-surface-2/40" />
          <div className="panel h-40 animate-pulse bg-surface-2/40" />
        </div>
      </>
    );
  }

  if (state.error || !recording) {
    return (
      <>
        <Topbar title="Recording" subtitle="GET /api/v1/recordings/{recording_id}" />
        <div className="p-6">
          <div className="panel">
            <LoadError error={state.error} onRetry={state.refetch} />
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
        title="Xoá bản ghi này?"
        description="Backend nhận yêu cầu và xử lý bất đồng bộ (202 accepted). File trên storage sẽ bị xoá vĩnh viễn."
        confirmLabel="Xoá bản ghi"
        destructive
        loading={busy === "delete"}
        onConfirm={() => void remove()}
      />
      {deleteProgress ? (
        <div className="px-6 pt-4">
          <div className="panel p-4">
            <DeleteProgressBar progress={deleteProgress} />
          </div>
        </div>
      ) : null}
      <Topbar
        title={storageKeyLabel(recording.storage_key)}
        subtitle={`${recording.format} · ${recording.storage_tier} · ${recording.id}`}
        actions={
          <div className="flex items-center gap-2">
            {/* Removed: a raw <a href="/api/v1/recordings/{id}/playback"> button.
                A plain browser navigation cannot send the X-API-Key header, so it
                always answered {"detail":"Invalid or missing API key."}. Playback
                happens in <RecordingPlayer/> below, which fetches the signed URL
                through the authenticated api-client. */}
            {segmented ? (
              <Button size="sm" variant="outline" onClick={startExport} disabled={busy !== null}>
                {busy === "export" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <FileVideo className="h-3.5 w-3.5" />
                )}
                Export MP4
              </Button>
            ) : (
              <Button size="sm" variant="outline" asChild>
                <a href={recordingsRepository.urls.download(recording.id)}>
                  <Download className="h-3.5 w-3.5" /> Download
                </a>
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setConfirmOpen(true)}
              disabled={busy !== null}
            >
              {busy === "delete" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              Delete
            </Button>
          </div>
        }
      />

      <div className="space-y-6 p-6">
        <Link
          to="/recordings"
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Tất cả recordings
        </Link>

        {actionError ? (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3">
            <div className="text-xs font-medium text-destructive">
              {describeApiError(actionError).title}
            </div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              {describeApiError(actionError).message}
            </div>
          </div>
        ) : null}

        {exportJob ? (
          <div className="rounded-md border border-border bg-surface-2 px-4 py-3 font-mono text-[11px] text-muted-foreground">
            export job <span className="text-signal">{exportJob}</span> · queued — theo dõi qua GET
            /api/v1/recordings/export-jobs/{"{job_id}"}
          </div>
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

        <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <section className="panel overflow-hidden">
            {/* Trinh phat that su: xin URL ky san qua /playback roi dua cho
                hls.js (HLS) hoac <video src> (MP4). */}
            <RecordingPlayer recordingId={recording.id} />
            <div className="space-y-1 border-t border-border p-5">
              <div className="font-mono text-[11px] uppercase tracking-widest text-muted-foreground">
                storage_key
              </div>
              <div className="break-all font-mono text-xs">{recording.storage_key}</div>
            </div>
          </section>

          <div className="space-y-6">
            <section className="panel p-5">
              <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
                metadata
              </div>
              <dl className="mt-3 space-y-2 text-xs">
                <Field label="duration" value={fmtDuration(recording.duration_seconds)} />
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
              <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
                source
              </div>
              {target ? (
                <Link
                  to="/targets/$id"
                  params={{ id: target.id }}
                  className="mt-3 flex items-center gap-3 hover:text-primary"
                >
                  <TargetAvatar
                    username={target.username}
                    displayName={target.display_name}
                    avatarUrl={target.avatar_url}
                    live={target.is_live}
                    size={36}
                  />
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">@{target.username}</div>
                    <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                      <PlatformDot platform={target.platform} />
                      {target.platform}
                    </div>
                  </div>
                </Link>
              ) : (
                <div className="mt-3 text-xs text-muted-foreground">
                  Không xác định được target.
                </div>
              )}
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

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="font-mono text-[11px] text-muted-foreground">{label}</dt>
      <dd className="truncate font-mono text-[11px]">{value}</dd>
    </div>
  );
}
