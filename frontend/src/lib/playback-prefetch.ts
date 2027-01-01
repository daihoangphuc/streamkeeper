import { preloadHlsModule } from "@/components/player/use-hls-player";
import { getResumeSeconds, getWatchProgress } from "@/lib/player-prefs";
import { qk } from "@/lib/queries";
import { getGlobalQueryClient, registerCachePurger } from "@/lib/query-client";
import { recordingsRepository } from "@/lib/repositories/recordings";

const _prefetchTimers = new Map<string, number>();
let _activePrefetchAbort: { recordingId: string; controller: AbortController } | null = null;

function _abortActivePrefetch(exceptRecordingId?: string): void {
  if (_activePrefetchAbort && _activePrefetchAbort.recordingId !== exceptRecordingId) {
    _activePrefetchAbort.controller.abort();
    _activePrefetchAbort = null;
  }
}

registerCachePurger(() => {
  if (typeof window !== "undefined") {
    for (const timer of _prefetchTimers.values()) {
      window.clearTimeout(timer);
    }
  }
  _prefetchTimers.clear();
  _abortActivePrefetch();
});

export function prefetchPlayback(recordingId: string): void {
  preloadHlsModule();
  const qc = getGlobalQueryClient();
  if (!qc) return;
  if (qc.getQueryData(qk.playback(recordingId))) return;
  _abortActivePrefetch(recordingId);
  const controller = new AbortController();
  _activePrefetchAbort = { recordingId, controller };
  const startSeconds = getResumeSeconds(getWatchProgress(recordingId)) ?? undefined;
  void qc
    .prefetchQuery({
      queryKey: qk.playback(recordingId),
      queryFn: () =>
        recordingsRepository.playback(recordingId, {
          prefetch: true,
          // Hover prefetch must never compete with an in-flight playback.
          priority: "low",
          signal: controller.signal,
          ...(startSeconds ? { startSeconds } : {}),
        }),
      staleTime: 60_000,
    })
    .catch(() => {})
    .finally(() => {
      if (_activePrefetchAbort?.controller === controller) {
        _activePrefetchAbort = null;
      }
    });
}

export function schedulePlaybackPrefetch(recordingId: string, delayMs = 650): void {
  if (typeof window === "undefined") return;
  // Cancel pending hover timers for other cards so sweeping across a recording
  // grid only warms the card the user actually rests on (bounded for 1 GB VPS).
  for (const [otherId, otherTimer] of _prefetchTimers.entries()) {
    if (otherId !== recordingId) {
      window.clearTimeout(otherTimer);
      _prefetchTimers.delete(otherId);
    }
  }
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
