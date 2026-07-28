import { useMemo } from "react"
import { cn } from "@/lib/utils"

export interface UploadProgressBarProps {
  percent: number
  phase: string
  etaSeconds?: number | null
  customLabel?: string
  className?: string
}

function getPhaseLabel(phase: string): string {
  switch (phase) {
    case "deleting":
      return "Đang xóa..."
    case "closing":
      return "Đang đóng file..."
    case "uploading":
      return "Đang tải lên Telegram..."
    case "finalizing":
      return "Đang hoàn tất..."
    case "downloading":
      return "Đang tải dữ liệu từ Telegram..."
    case "remuxing":
      return "Đang đóng gói file MP4..."
    case "exporting":
      return "Đang tạo file MP4..."
    default:
      return "Đang xử lý..."
  }
}

function formatEta(etaSeconds: number | null | undefined): string | null {
  if (!etaSeconds || etaSeconds <= 0) return null
  if (etaSeconds < 60) {
    return `còn ~${etaSeconds}s`
  }
  const mins = Math.ceil(etaSeconds / 60)
  return `còn ~${mins} phút`
}

export function UploadProgressBar({
  percent,
  phase,
  etaSeconds,
  customLabel,
  className,
}: UploadProgressBarProps) {
  const safePercent = useMemo(
    () => Math.min(Math.max(Number.isFinite(percent) ? percent : 0, 0), 100),
    [percent],
  )
  const phaseLabel = customLabel || getPhaseLabel(phase)
  const etaText = formatEta(etaSeconds)

  return (
    <div className={cn("w-full space-y-1.5 text-xs", className)}>
      <div className="flex items-center justify-between text-muted-foreground">
        <span className="font-medium text-foreground">{phaseLabel}</span>
        <div className="flex items-center gap-2">
          {etaText ? <span>{etaText}</span> : null}
          <span className="font-mono font-semibold">{safePercent.toFixed(1)}%</span>
        </div>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-secondary">
        <div
          className="h-full bg-primary transition-all duration-300 ease-out"
          style={{ width: `${safePercent}%` }}
        />
      </div>
    </div>
  )
}
