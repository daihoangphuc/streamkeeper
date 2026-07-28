// Feature hook surface for recordings. Re-exports generated query/mutation hooks
// plus the plain request functions used for presigned-URL flows.
import { useQuery } from "@tanstack/react-query"
import { customInstance } from "@/api/client"

export {
  useListRecordings,
  useGetRecording,
  useDeleteRecording,
  useThumbnailRecording,
  useDownloadRecording,
  downloadRecording,
  thumbnailRecording,
} from "@/api/endpoints"
export type { RecordingOut } from "@/api/endpoints"

export type PlaybackInfo = { url: string; format: string }

// Hand-written rather than orval-generated: /playback and /export are not in the
// committed openapi.json, and regenerating would churn every generated file.
export const playbackRecording = (recordingId: string, signal?: AbortSignal) =>
  customInstance<PlaybackInfo>({
    url: `/api/v1/recordings/${recordingId}/playback`,
    method: "GET",
    signal,
  })

export function usePlaybackRecording(recordingId: string) {
  return useQuery({
    queryKey: [`/api/v1/recordings/${recordingId}/playback`],
    queryFn: ({ signal }) => playbackRecording(recordingId, signal),
    enabled: Boolean(recordingId),
    // The signed URL outlives a normal session; no need to refetch on focus.
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  })
}

// The MP4 export is a streaming attachment, not JSON -- it must be opened as a
// navigation, not fetched, or the whole file lands in memory. A navigation
// cannot send the Bearer header, so ask the API for a short-lived signed URL
// first and navigate to that instead.
export const exportUrlRecording = (recordingId: string) =>
  customInstance<{ url: string }>({
    url: `/api/v1/recordings/${recordingId}/export-url`,
    method: "GET",
  })

export interface ExportJobCreateResponse {
  job_id: string
  state: string
  phase?: string
  percent: number
  queue_position: number
  cached: boolean
}

export const createExportJob = (recordingId: string) =>
  customInstance<ExportJobCreateResponse>({
    url: `/api/v1/recordings/${recordingId}/export-jobs`,
    method: "POST",
  })

export interface ExportJobResponse {
  job_id: string
  state: string
  phase?: string
  percent: number
  queue_position: number
  downloaded?: number
  download_total?: number
  out_time_seconds: number
  duration_seconds: number | null
  error?: string | null
  download_url?: string | null
}

export const getExportJob = (jobId: string) =>
  customInstance<ExportJobResponse>({
    url: `/api/v1/recordings/export-jobs/${jobId}`,
    method: "GET",
  })
