import { StatusPill } from "@/components/badges";
import type { RecordingOut, SessionOut } from "@/lib/api-types";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { useLang } from "@/lib/i18n";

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
  const vi = useLang() === "vi";

  return (
    <div className="space-y-6">
      <section className="panel p-4 sm:p-5">
        <h2 className="data-label">{vi ? "Thông tin tệp" : "Metadata"}</h2>
        <dl className="mt-3 space-y-2 text-xs">
          <Field
            label={vi ? "Thời lượng" : "Duration"}
            value={fmtDuration(displayDurationSeconds)}
          />
          <Field
            label={vi ? "Dung lượng" : "File size"}
            value={fmtBytes(recording.file_size_bytes)}
          />
          <Field label={vi ? "Độ phân giải" : "Resolution"} value={recording.resolution ?? "—"} />
          <Field label="Video codec" value={recording.video_codec ?? "—"} />
          <Field label="Audio codec" value={recording.audio_codec ?? "—"} />
          <Field label={vi ? "Định dạng" : "Format"} value={recording.format} />
          <Field label={vi ? "Lưu trữ" : "Storage tier"} value={recording.storage_tier} />
          <Field label={vi ? "Trạng thái" : "State"} value={recording.state} />
          <Field label={vi ? "Thời gian tạo" : "Created"} value={fmtAgo(recording.created_at)} />
        </dl>
      </section>

      <section className="panel p-4 sm:p-5">
        <h2 className="data-label">{vi ? "Phiên ghi hình" : "Recording session"}</h2>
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
