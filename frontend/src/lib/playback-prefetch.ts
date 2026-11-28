import { qk } from "@/lib/queries";
import { getGlobalQueryClient } from "@/lib/query-client";
import { recordingsRepository } from "@/lib/repositories";

export function prefetchPlayback(recordingId: string): void {
  const qc = getGlobalQueryClient();
  if (!qc) return;
  if (qc.getQueryData(qk.playback(recordingId))) return;
  void recordingsRepository
    .playback(recordingId)
    .then((pb) => {
      qc.setQueryData(qk.playback(recordingId), pb);
    })
    .catch(() => {});
}
