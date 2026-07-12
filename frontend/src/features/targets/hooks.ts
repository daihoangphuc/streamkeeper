// Feature hook surface. Re-exports the generated targets/sessions/platforms
// hooks so components import from one stable place.
export {
  useListTargets,
  useGetTarget,
  useCreateTarget,
  useUpdateTarget,
  useDeleteTarget,
  useListTargetSessions,
  useStopTarget,
} from "@/api/endpoints"
export { useListPlatforms } from "@/api/endpoints"
export { useGetSession } from "@/api/endpoints"
export type { TargetOut, TargetCreate, TargetUpdate, SessionOut, PlatformOut } from "@/api/endpoints"
