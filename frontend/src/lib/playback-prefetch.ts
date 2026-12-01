import { preloadHlsModule } from "@/components/player/use-hls-player";
import { getResumeSeconds, getWatchProgress } from "@/lib/player-prefs";
import { qk } from "@/lib/queries";
import { getGlobalQueryClient, registerCachePurger } from "@/lib/query-client";
import { recordingsRepository } from "@/lib/repositories/recordings";

const _prefetchTimers = new Map<string, number>();

registerCachePurger(() => {
  if (typeof window !== "undefined") {
    for (const timer of _prefetchTimers.values()) {
      window.clearTimeout(timer);
    }
  }
  _prefetchTimers.clear();
});

export function prefetchPlayback(recordingId: string): void {
  preloadHlsModule();
  const qc = getGlobalQueryClient();
  if (!qc) return;
  if (qc.getQueryData(qk.playback(recordingId))) return;
  const startSeconds = getResumeSeconds(getWatchProgress(recordingId)) ?? undefined;
  void qc
    .prefetchQuery({
      queryKey: qk.playback(recordingId),
      queryFn: () =>
        recordingsRepository.playback(recordingId, {
          prefetch: true,
          ...(startSeconds ? { startSeconds } : {}),
        }),
      staleTime: 60_000,
    })
    .catch(() => {});
}

export function schedulePlaybackPrefetch(recordingId: string, delayMs = 120): void {
  if (typeof window === "undefined") return;
  const qc = getGlobalQueryClient();
  if (!qc || qc.getQueryData(qk.playback(recordingId))) return;
  if (_prefetchTimers.has(recordingId)) return;
  const timer = window.setTimeout(() => {
    _prefetchTimers.delete(recordingId);
    prefetchPlayback(recordingId);
  }, delayMs);
  _prefetchTimers.set(recordingId, timer);
}

export function cancelPlaybackPrefetch(recordingId: string): void {
  const timer = _prefetchTimers.get(recordingId);
  if (timer === undefined) return;
  if (typeof window !== "undefined") {
    window.clearTimeout(timer);
  }
  _prefetchTimers.delete(recordingId);
}
