import { StatusPill } from "@/components/badges";
import type { RecordingOut, SessionOut } from "@/lib/api-types";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="shrink-0 font-mono text-[11px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate font-mono text-[11px] tabular-nums">{value}</dd>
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
        <h2 className="data-label">Metadata</h2>
        <dl className="mt-3 space-y-2 text-xs">
          <Field label="Duration" value={fmtDuration(displayDurationSeconds)} />
          <Field label="File size" value={fmtBytes(recording.file_size_bytes)} />
          <Field label="Resolution" value={recording.resolution ?? "—"} />
          <Field label="Video codec" value={recording.video_codec ?? "—"} />
          <Field label="Audio codec" value={recording.audio_codec ?? "—"} />
          <Field label="Format" value={recording.format} />
          <Field label="Storage tier" value={recording.storage_tier} />
          <Field label="State" value={recording.state} />
          <Field label="Created" value={fmtAgo(recording.created_at)} />
        </dl>
      </section>

      <section className="panel p-4 sm:p-5">
        <h2 className="data-label">Recording session</h2>
        {session ? (
          <div className="mt-4 space-y-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill status={session.status} />
              <span className="break-all font-mono text-[11px] text-muted-foreground">
                {session.id}
              </span>
            </div>
            {session.error_message ? (
              <div role="alert" className="font-mono text-[11px] text-destructive">
                {session.error_message}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="mt-3 text-xs text-muted-foreground">—</div>
        )}
      </section>
    </div>
  );
}
