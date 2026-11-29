import { StatusPill } from "@/components/badges";
import type { RecordingOut, SessionOut } from "@/lib/api-types";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="font-mono text-[11px] text-muted-foreground">{label}</dt>
      <dd className="truncate font-mono text-[11px] tabular-nums">{value}</dd>
    </div>
  );
}

export function RecordingMetadataSidebar({
  recording,
  displayDurationSeconds,
  session,
}: {
  recording: RecordingOut;
  displayDurationSeconds: number | null | undefined;
  session: SessionOut | null;
}) {
  return (
    <div className="space-y-6">
      <section className="panel p-4 sm:p-5">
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

      <section className="panel p-4 sm:p-5">
        <div className="data-label">recording session</div>
        {session ? (
          <div className="mt-4 space-y-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill status={session.status} />
              <span className="break-all font-mono text-[11px] text-muted-foreground">
                {session.id}
              </span>
            </div>
            {session.error_message ? (
              <div className="font-mono text-[11px] text-destructive">{session.error_message}</div>
            ) : null}
          </div>
        ) : (
          <div className="mt-3 text-xs text-muted-foreground">—</div>
        )}
      </section>
    </div>
  );
}
