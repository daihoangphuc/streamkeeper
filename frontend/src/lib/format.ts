import { formatDistanceToNowStrict } from "date-fns"

export function formatBytes(bytes?: number | null): string {
  if (bytes == null) return "\u2014"
  if (bytes === 0) return "0 B"
  const units = ["B", "KB", "MB", "GB", "TB"]
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  const value = bytes / Math.pow(1024, i)
  const digits = value >= 10 || i === 0 ? 0 : 1
  return `${Number(value.toFixed(digits))} ${units[i]}`
}

export function formatDuration(seconds?: number | null): string {
  if (seconds == null) return "\u2014"
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
  return `${m}:${String(sec).padStart(2, "0")}`
}

export function formatRelative(value?: string | null): string {
  if (!value) return "\u2014"
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return "\u2014"
  return `${formatDistanceToNowStrict(d)} ago`
}

export function formatDateTime(value?: string | null): string {
  if (!value) return "\u2014"
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return "\u2014"
  return d.toLocaleString()
}
