import { ChevronDown } from "lucide-react";

import { StatusPill } from "@/components/badges";
import type { RecordingOut, SessionOut } from "@/lib/api-types";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { useLang } from "@/lib/i18n";

function CompactField({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="font-mono text-[10px] text-muted-foreground">{label}</dt>
      <dd className="truncate font-mono text-[11px] tabular-nums text-foreground" title={value}>
        {value}
      </dd>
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
  useLang();
  const codecSummary = [recording.video_codec, recording.audio_codec].filter(Boolean).join("/");
  const summaryChips = [
    fmtDuration(displayDurationSeconds),
    fmtBytes(recording.file_size_bytes),
    recording.resolution,
    codecSummary || null,
    recording.format,
    recording.storage_tier,
    fmtAgo(recording.created_at),
  ].filter((item): item is string => Boolean(item && item !== "—"));

  return (
    <details open={Boolean(session?.error_message)} className="panel group/meta overflow-hidden">
      <summary className="flex cursor-pointer list-none items-start justify-between gap-2 px-3.5 py-3 transition-colors hover:bg-surface-2/40 [&::-webkit-details-marker]:hidden">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="data-label">Metadata</span>
            {session ? (
              <StatusPill status={session.status} />
            ) : (
              <StatusPill status={recording.state} />
            )}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
            {summaryChips.map((chip, idx) => (
              <span key={`${chip}-${idx}`} className="inline-flex items-center gap-1.5">
                {idx > 0 ? <span aria-hidden="true">·</span> : null}
                <span>{chip}</span>
              </span>
            ))}
          </div>
        </div>
        <ChevronDown
          aria-hidden="true"
          className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 group-open/meta:rotate-180"
        />
      </summary>

      <div className="space-y-3 border-t border-border/70 px-3.5 py-3">
        <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
          <CompactField label="Duration" value={fmtDuration(displayDurationSeconds)} />
          <CompactField label="File size" value={fmtBytes(recording.file_size_bytes)} />
          <CompactField label="Resolution" value={recording.resolution ?? "—"} />
          <CompactField label="Format" value={recording.format} />
          <CompactField label="Video codec" value={recording.video_codec ?? "—"} />
          <CompactField label="Audio codec" value={recording.audio_codec ?? "—"} />
          <CompactField label="Storage tier" value={recording.storage_tier} />
          <CompactField label="State" value={recording.state} />
          <CompactField label="Created" value={fmtAgo(recording.created_at)} />
        </dl>

        <div className="border-t border-border/60 pt-2.5">
          <div className="data-label">Recording session</div>
          {session ? (
            <div className="mt-1.5 space-y-1.5 text-xs">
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
            <div className="mt-1 text-xs text-muted-foreground">—</div>
          )}
        </div>
      </div>
    </details>
  );
}
