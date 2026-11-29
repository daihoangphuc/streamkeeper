import { Download } from "lucide-react";

import { Button } from "@/components/ui/button";
import type { ExportJobOut } from "@/lib/api-types";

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

export function ExportJobPanel({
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
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="data-label">
          export mp4 · <span className="text-signal">{job.job_id.slice(0, 8)}</span>
        </div>
        <div className="flex items-center gap-3">
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            {failed ? "failed" : `${percent.toFixed(0)}%`}
          </span>
          {running && !cancelled ? (
            <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
              Huỷ
            </Button>
          ) : null}
          {job.state === "done" ? (
            <Button type="button" size="sm" variant="outline" onClick={onDownloadAgain}>
              <Download className="h-3.5 w-3.5" aria-hidden="true" /> Tải lại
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
