import { useEffect } from "react"
import { useQueryClient, type Query } from "@tanstack/react-query"
import { toast } from "@/components/ui/sonner"
import { getApiKey } from "@/store/auth"
import { useConnectionStore } from "./connection"
import { useActivityStore } from "./activity"
import { useUploadProgressStore } from "./uploadProgress"

import { useDeleteProgressStore } from "./deleteProgress"
import { useExportProgressStore } from "./exportProgress"
import { getExportJob } from "@/features/recordings/hooks"

/*
 * Real-time integration, implemented per the spec's §6 pattern, with two
 * deliberate, documented adaptations that the real environment forces:
 *
 * 1. AUTH: EventSource cannot set an Authorization header, so the bearer key is
 *    passed as ?token= (the additive SSE route authenticates on it). We are not
 *    using cookies, so withCredentials is unnecessary.
 *
 * 2. CACHE KEYS: the §6 snippet invalidates literal keys like ["targets"], but
 *    Orval's generated query keys are the request PATHS (e.g. ["/api/v1/targets"]).
 *    Invalidating ["targets"] would therefore match nothing. We instead invalidate
 *    by a path-substring predicate, which is robust to Orval's key format and
 *    slightly over-invalidates (acceptable). session.progress still patches a
 *    single session entry directly to avoid a refetch storm, exactly as §6
 *    intends.
 *
 * 3. TRANSPORT: the backend has no Redis pub/sub channel today (live events only
 *    leave via HTTP webhooks), so the additive /api/v1/events/stream route derives
 *    these events by polling + diffing the DB. The event SHAPES below match §6
 *    exactly, so this hook is unchanged if a pub/sub channel is added later.
 */

type StreamEvent =
  | { type: "hello" }
  | { type: "target.went_live"; target_id: string }
  | { type: "target.went_offline"; target_id: string }
  | { type: "session.started"; target_id: string; session_id: string }
  | { type: "session.progress"; session_id: string; duration_seconds: number }
  | {
      type: "session.upload_progress"
      session_id: string
      target_id?: string
      phase: string
      done: number
      total: number
      bytes_done: number
      bytes_total: number
      percent: number
      eta_seconds: number | null
    }
  | { type: "session.completed"; session_id: string; target_id: string }
  | { type: "session.failed"; session_id: string; target_id: string; error: string }
  | {
      type: "recording.delete_progress"
      recording_id: string
      done: number
      total: number
      percent: number
      state: string
      error?: string
    }
  | {
      type: "recording.export_progress"
      job_id: string
      recording_id: string
      state: string
      phase?: string
      percent: number
      queue_position: number
      error?: string | null
    }

function keyIncludes(query: Query, needle: string): boolean {
  return query.queryKey.some((part) => typeof part === "string" && part.includes(needle))
}

export function useEventStream() {
  const queryClient = useQueryClient()

  useEffect(() => {
    const apiKey = getApiKey()
    if (!apiKey) return

    const { setStatus, markEvent } = useConnectionStore.getState()
    const pushActivity = useActivityStore.getState().push
    const invalidatePath = (needle: string) =>
      queryClient.invalidateQueries({ predicate: (q) => keyIncludes(q, needle) })

    const url = `/api/v1/events/stream?token=${encodeURIComponent(apiKey)}`
    const source = new EventSource(url)

    setStatus("connecting")
    source.onopen = () => setStatus("open")
    source.onerror = () => {
      setStatus(source.readyState === EventSource.CLOSED ? "closed" : "reconnecting")
    }

    source.onmessage = (event) => {
      markEvent()
      useDeleteProgressStore.getState().touchAll()
      useExportProgressStore.getState().touchAll()
      useUploadProgressStore.getState().touchAll()
      let payload: StreamEvent
      try {
        payload = JSON.parse(event.data)
      } catch {
        return
      }

      switch (payload.type) {
        case "target.went_live":
          invalidatePath("/targets")
          pushActivity({ kind: "live", targetId: payload.target_id, message: "A target went live" })
          break
        case "target.went_offline":
          invalidatePath("/targets")
          pushActivity({ kind: "offline", targetId: payload.target_id, message: "A target went offline" })
          break
        case "session.started":
          invalidatePath("/targets")
          invalidatePath("/recordings")
          pushActivity({ kind: "started", targetId: payload.target_id, sessionId: payload.session_id, message: "Recording started" })
          break
        case "session.upload_progress":
          if (payload.phase === "done" || payload.phase === "failed") {
            useUploadProgressStore.getState().removeProgress(payload.session_id)
          } else {
            useUploadProgressStore.getState().setProgress(payload)
          }
          break
        case "recording.delete_progress":
          if (payload.state === "deleted") {
            useDeleteProgressStore.getState().removeDeleteProgress(payload.recording_id)
            invalidatePath("/recordings")
            toast.success("Bản ghi đã được xóa")
          } else if (payload.state === "active") {
            useDeleteProgressStore.getState().removeDeleteProgress(payload.recording_id)
            invalidatePath("/recordings")
            toast.error(payload.error || "Xóa bản ghi thất bại")
          } else {
            useDeleteProgressStore.getState().setDeleteProgress(payload)
          }
          break
        case "recording.export_progress":
          if (payload.state === "queued" || payload.state === "running") {
            useExportProgressStore.getState().setExportProgress({
              jobId: payload.job_id,
              recordingId: payload.recording_id,
              state: payload.state,
              phase: payload.phase,
              percent: payload.percent,
              queuePosition: payload.queue_position,
              error: payload.error,
            })
          } else if (payload.state === "done") {
            useExportProgressStore.getState().setExportProgress({
              jobId: payload.job_id,
              recordingId: payload.recording_id,
              state: payload.state,
              phase: "done",
              percent: 100,
              queuePosition: 0,
              error: null,
            })
            invalidatePath("/recordings")

            if (useExportProgressStore.getState().isOwnedJob(payload.job_id)) {
              getExportJob(payload.job_id).then((jobDetail) => {
                if (jobDetail.download_url) {
                  window.location.href = jobDetail.download_url
                }
              }).catch((err) => {
                console.error("Failed to fetch export job details", err)
              }).finally(() => {
                useExportProgressStore.getState().unmarkOwnedJob(payload.job_id)
                useExportProgressStore.getState().removeExportProgress(payload.recording_id)
              })
            } else {
              useExportProgressStore.getState().removeExportProgress(payload.recording_id)
            }
          } else if (payload.state === "failed") {
            useExportProgressStore.getState().removeExportProgress(payload.recording_id)
            toast.error(payload.error || "Export thất bại")
          } else if (payload.state === "expired") {
            useExportProgressStore.getState().removeExportProgress(payload.recording_id)
          }
          break
        case "session.completed":
          useUploadProgressStore.getState().removeProgress(payload.session_id)
          invalidatePath("/targets")
          invalidatePath("/recordings")
          pushActivity({ kind: "completed", targetId: payload.target_id, sessionId: payload.session_id, message: "Recording finished" })
          toast.success("Bản ghi đã hoàn tất và lưu trữ thành công")
          break
        case "session.failed":
          useUploadProgressStore.getState().removeProgress(payload.session_id)
          invalidatePath("/targets")
          invalidatePath("/recordings")
          pushActivity({ kind: "failed", targetId: payload.target_id, sessionId: payload.session_id, message: "Recording failed" })
          break
        case "session.progress":
          queryClient.setQueriesData(
            { predicate: (q) => keyIncludes(q, `/sessions/${payload.session_id}`) },
            (old: unknown) =>
              old && typeof old === "object"
                ? { ...(old as Record<string, unknown>), duration_seconds: payload.duration_seconds }
                : old,
          )
          break
        default:
          break
      }
    }

    const timer = setInterval(() => {
      const expired = useDeleteProgressStore.getState().purgeExpired()
      if (expired.length > 0) {
        invalidatePath("/recordings")
        toast.warning("Mất tín hiệu tiến trình xóa. Đang làm mới danh sách...")
      }
      const expiredExp = useExportProgressStore.getState().purgeExpired()
      if (expiredExp.length > 0) {
        toast.warning("Mất tín hiệu tiến trình export. Đang làm mới danh sách...")
      }
      const expiredUp = useUploadProgressStore.getState().purgeExpired()
      if (expiredUp.length > 0) {
        toast.warning("Mất tín hiệu tiến trình upload. Đang làm mới danh sách...")
      }
    }, 5000)

    return () => {
      clearInterval(timer)
      source.close()
      setStatus("closed")
    }
  }, [queryClient])
}
