// Feature hook surface for recordings. Re-exports generated query/mutation hooks
// plus the plain request functions used for presigned-URL flows.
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
