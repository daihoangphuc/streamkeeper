import { Download } from "lucide-react";

import { Button } from "@/components/ui/button";
import type { ExportJobOut } from "@/lib/api-types";
import { useLang } from "@/lib/i18n";

/** Nhan cho tung pha cua job export. */
function exportPhaseLabel(job: ExportJobOut, vi: boolean, isAdmin: boolean): string {
  if (job.state === "failed") {
    if (job.error === "cancelled") return vi ? "Đã huỷ" : "Cancelled";
    return vi ? "Thất bại" : "Failed";
  }
  if (job.state === "done") {
    if (!job.download_url && job.job_id.startsWith("local-")) {
      return vi ? "Xong — đã lưu vào máy" : "Done — saved to disk";
    }
    return vi ? "Xong — đang tải về" : "Done — downloading";
  }
  if (job.phase === "downloading") {
    const total = job.download_total ?? 0;
    if (total) {
      return vi
        ? `Đang chuẩn bị dữ liệu video (${job.downloaded ?? 0}/${total})`
        : `Preparing video data (${job.downloaded ?? 0}/${total})`;
    }
    return vi ? "Đang chuẩn bị dữ liệu video" : "Preparing video data";
  }
  if (job.phase === "remuxing") {
    if (job.job_id.startsWith("local-")) {
      return isAdmin
        ? vi
          ? "Đang ghép MP4 trên trình duyệt"
          : "Remuxing MP4 in browser"
        : vi
          ? "Đang hoàn tất file MP4"
          : "Finalizing MP4 file";
    }
    return isAdmin
      ? vi
        ? "Đang ghép MP4 (ffmpeg)"
        : "Remuxing MP4 (ffmpeg)"
      : vi
        ? "Đang hoàn tất file MP4"
        : "Finalizing MP4 file";
  }
  const queue = job.queue_position ?? 0;
  if (queue > 0) {
    return vi ? `Đang chờ hàng đợi (vị trí ${queue})` : `Queued (position ${queue})`;
  }
  return vi ? "Đang chờ hàng đợi" : "Queued";
}

export function ExportJobPanel({
  job,
  durationMs,
  isAdmin = false,
  onCancel,
  onDownloadAgain,
}: {
  job: ExportJobOut;
  durationMs: number | null;
  isAdmin?: boolean;
  onCancel: () => void;
  onDownloadAgain: () => void;
}) {
  const vi = useLang() !== "en";
  const failed = job.state === "failed";
  const cancelled = failed && job.error === "cancelled";
  const running = job.state === "queued" || job.state === "running";
  const percent = Math.min(Math.max(job.percent ?? 0, 0), 100);

  return (
    <div
      role={failed ? "alert" : "status"}
      aria-live="polite"
      className={`rounded-md border px-4 py-3 ${
        failed ? "border-destructive/30 bg-destructive/5" : "border-border bg-surface-2"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className={isAdmin ? "data-label" : "text-xs font-semibold text-foreground"}>
          {isAdmin ? (
            <>
              export mp4 · <span className="text-signal">{job.job_id.slice(0, 8)}</span>
            </>
          ) : vi ? (
            "Xuất video MP4"
          ) : (
            "MP4 export"
          )}
        </div>
        <div className="flex items-center gap-3">
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            {failed ? (vi ? "thất bại" : "failed") : `${percent.toFixed(0)}%`}
          </span>
          {running && !cancelled ? (
            <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
              {vi ? "Huỷ" : "Cancel"}
            </Button>
          ) : null}
          {job.state === "done" && job.download_url ? (
            <Button type="button" size="sm" variant="outline" onClick={onDownloadAgain}>
              <Download className="h-3.5 w-3.5" aria-hidden="true" />{" "}
              {vi ? "Tải lại" : "Download again"}
            </Button>
          ) : null}
        </div>
      </div>
      {!failed ? (
        <div
          role="progressbar"
          aria-label={vi ? "Tiến trình xuất MP4" : "MP4 export progress"}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
          className="mt-2 h-1.5 overflow-hidden rounded-full bg-background"
        >
          <div
            className="h-full origin-left bg-primary transition-transform duration-300"
            style={{ transform: `scaleX(${percent / 100})` }}
          />
        </div>
      ) : null}
      <div className="mt-1 font-mono text-[11px] text-muted-foreground">
        {exportPhaseLabel(job, vi, isAdmin)}
        {isAdmin && failed && job.error && job.error !== "cancelled" ? ` · ${job.error}` : ""}
        {isAdmin && job.state === "done" && durationMs !== null
          ? ` · ${vi ? "xong trong" : "completed in"} ${(durationMs / 1000).toFixed(1)}s`
          : ""}
      </div>
    </div>
  );
}
