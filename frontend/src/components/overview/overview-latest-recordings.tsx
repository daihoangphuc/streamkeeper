import { Link } from "@tanstack/react-router";

import { PlatformDot } from "@/components/badges";
import { PanelHeader } from "@/components/overview/kpi";
import { RecordingThumb } from "@/components/recording-thumb";
import type { RecordingOut, TargetOut } from "@/lib/api-types";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { useLang, useT } from "@/lib/i18n";
import { formatRecordingTitle } from "@/lib/recording-display";

export function OverviewLatestRecordings({
  initialLoading,
  recordings,
  targetByRecording,
}: {
  initialLoading: boolean;
  recordings: RecordingOut[];
  targetByRecording: Map<string, TargetOut>;
}) {
  const tr = useT();
  const lang = useLang();
  const vi = lang !== "en";

  return (
    <section className="panel">
      <PanelHeader
        eyebrow="Archive"
        title={tr("overview.latestRecordings")}
        action={
          <Link to="/recordings" className="text-xs text-muted-foreground hover:text-foreground">
            {vi ? "Toàn bộ thư viện" : "Full library"}
          </Link>
        }
      />
      <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 sm:p-5 lg:grid-cols-4">
        {recordings.slice(0, 4).map((r, idx) => {
          const t = targetByRecording.get(r.id) ?? null;
          const title = formatRecordingTitle({ recording: r, target: t, lang });
          return (
            <Link
              key={r.id}
              to="/recordings/$id"
              params={{ id: r.id }}
              className="group panel-raised overflow-hidden"
            >
              <div className="scanline relative aspect-video overflow-hidden bg-black">
                <div className="h-full w-full transition-transform duration-300 group-hover:scale-105">
                  <RecordingThumb
                    recordingId={r.id}
                    thumbnailKey={r.thumbnail_key}
                    thumbnailUrl={r.thumbnail_url}
                    eager={idx < 2}
                  />
                </div>
                <div className="absolute inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-black/85 to-transparent px-2 py-1.5 font-mono text-[10px]">
                  <span className="font-semibold uppercase text-white/90">{r.format}</span>
                  <span className="tabular-nums text-white">{fmtDuration(r.duration_seconds)}</span>
                </div>
              </div>
              <div className="p-3">
                <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  {t ? <PlatformDot platform={t.platform} /> : null}
                  <span className="truncate">{t ? `@${t.username}` : "—"}</span>
                </div>
                <div className="mt-1 line-clamp-1 text-sm font-medium">{title}</div>
                <div className="mt-1 flex items-center justify-between font-mono text-[10px] tabular-nums text-muted-foreground">
                  <span>{fmtBytes(r.file_size_bytes)}</span>
                  <span>{fmtAgo(r.created_at)}</span>
                </div>
              </div>
            </Link>
          );
        })}
        {!initialLoading && recordings.length === 0 ? (
          <div className="col-span-full py-8 text-center text-xs text-muted-foreground">
            {tr("overview.empty.recordings")}
          </div>
        ) : null}
      </div>
    </section>
  );
}
