import { Loader2, UploadCloud, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { fmtBytes } from "@/lib/format";
import type { DeleteProgress, UploadProgress } from "@/hooks/use-live-events";

function fmtEta(seconds: number | null): string {
  if (seconds == null) return "—";
  if (seconds <= 0) return "xong";
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m${s.toString().padStart(2, "0")}s`;
}

const PHASE_LABEL: Record<string, string> = {
  finalizing: "Đang hoàn tất phiên",
  uploading: "Đang lưu trữ đám mây",
  thumbnail: "Đang tạo thumbnail",
  playlist: "Đang xuất bản phát sóng",
  done: "Đã lưu xong",
  failed: "Upload thất bại",
};

/**
 * Thanh tiến trình upload sau khi bấm Stop.
 *
 * Backend vẫn luôn phát `session.upload_progress` qua SSE; phía FE trước đây
 * ném frame này vào feed hoạt động rồi thôi, nên màn hình "đứng im".
 */
export function UploadProgressBar({
  progress,
  className,
  compact = false,
}: {
  progress: UploadProgress;
  className?: string;
  compact?: boolean;
}) {
  const failed = progress.phase === "failed";
  const done = progress.phase === "done" || progress.percent >= 100;
  const label = PHASE_LABEL[progress.phase] ?? progress.phase;
  const pct = Math.min(100, Math.max(2, progress.percent ?? 0));

  return (
    <div className={cn("w-full", className)} aria-live="polite">
      <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
        {done || failed ? (
          <UploadCloud
            aria-hidden="true"
            className={cn("h-3.5 w-3.5", failed ? "text-destructive" : "text-success")}
          />
        ) : (
          <span className="sk-spinner inline-flex text-primary" aria-hidden="true">
            <Loader2 className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
        )}
        <span className={cn(failed && "text-destructive")}>{label}</span>
        <span className="tabular-nums">{(progress.percent ?? 0).toFixed(0)}%</span>
        {!compact ? (
          <>
            {progress.total > 0 ? (
              <span className="tabular-nums">
                {progress.done}/{progress.total} segment
              </span>
            ) : null}
            {progress.bytes_total > 0 ? (
              <span className="tabular-nums">
                {fmtBytes(progress.bytes_done)} / {fmtBytes(progress.bytes_total)}
              </span>
            ) : null}
            {!done && !failed ? (
              <span className="tabular-nums">ETA {fmtEta(progress.eta_seconds)}</span>
            ) : null}
          </>
        ) : null}
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress.percent ?? 0)}
        className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
      >
        <div
          className={cn(
            "h-full w-full origin-left transition-transform duration-500 ease-smooth",
            failed ? "bg-destructive" : done ? "bg-success" : "bg-primary",
          )}
          style={{ transform: `scaleX(${pct / 100})` }}
        />
      </div>
    </div>
  );
}

/** Thanh tiến trình xoá bản ghi (DELETE trả 202, backend xoá nền). */
export function DeleteProgressBar({
  progress,
  className,
}: {
  progress: Pick<DeleteProgress, "percent" | "done" | "total" | "state" | "error">;
  className?: string;
}) {
  const failed = progress.state === "active" && !!progress.error;
  const pct = Math.min(100, Math.max(2, progress.percent ?? 0));
  const statusText = failed
    ? `Xoá thất bại: ${progress.error}`
    : progress.state === "deleted"
      ? "Đã xoá xong"
      : "Đang xoá trên storage";

  return (
    <div className={cn("w-full", className)} aria-live="polite">
      <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
        {progress.state === "deleted" ? (
          <Trash2 className="h-3.5 w-3.5 text-success" aria-hidden="true" />
        ) : (
          <span className="sk-spinner inline-flex text-destructive" aria-hidden="true">
            <Loader2 className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
        )}
        <span className={cn(failed && "text-destructive")}>{statusText}</span>
        <span className="tabular-nums">{(progress.percent ?? 0).toFixed(0)}%</span>
        {progress.total > 0 ? (
          <span className="tabular-nums">
            {progress.done}/{progress.total}
          </span>
        ) : null}
      </div>
      <div
        role="progressbar"
        aria-label={statusText}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress.percent ?? 0)}
        className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
      >
        <div
          className={cn(
            "h-full w-full origin-left transition-transform duration-500 ease-smooth",
            failed
              ? "bg-destructive"
              : progress.state === "deleted"
                ? "bg-success"
                : "bg-destructive",
          )}
          style={{ transform: `scaleX(${pct / 100})` }}
        />
      </div>
    </div>
  );
}
