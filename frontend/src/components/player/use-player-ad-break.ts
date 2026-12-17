import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

import { useAdConsent } from "@/lib/ad-consent";
import {
  evaluatePlayerAdBreak,
  fetchVastCreative,
  markPlayerAdShown,
  type PlayerAdDecision,
  type PlayerAdSlot,
  type VastCreative,
} from "@/lib/player-ads";
import { useAdsConfig } from "@/lib/use-ads-config";

export type ActivePlayerAdBreak =
  | {
      kind: "loading";
      slot: PlayerAdSlot;
      skipSeconds: number;
      allowOverlayFallback: boolean;
    }
  | {
      kind: "vast";
      slot: PlayerAdSlot;
      creative: VastCreative;
      skipSeconds: number;
      allowOverlayFallback: boolean;
    }
  | {
      kind: "overlay";
      slot: PlayerAdSlot;
      skipSeconds: number;
    };

/**
 * Coordinates YouTube-style Pre-roll and Mid-roll ad breaks inside RecordingPlayer
 * without disturbing the underlying HLS MSE buffer or triggering ads for Paid/Admin users.
 */
export function usePlayerAdBreak({
  recordingId,
  adFree,
  videoRef,
  hasStarted,
  isPlaying,
  loading,
  hasError,
  duration,
  rawTogglePlay,
}: {
  recordingId: string;
  adFree: boolean;
  videoRef: RefObject<HTMLVideoElement | null>;
  hasStarted: boolean;
  isPlaying: boolean;
  loading: boolean;
  hasError: boolean;
  duration: number;
  rawTogglePlay: () => void;
}) {
  const adsConfig = useAdsConfig();
  const consent = useAdConsent();

  const [activeBreak, setActiveBreak] = useState<ActivePlayerAdBreak | null>(null);
  const activeBreakRef = useRef<ActivePlayerAdBreak | null>(null);
  const resumeCallbackRef = useRef<(() => void) | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const prerollAttemptedRef = useRef(false);
  const watchedSinceLastAdRef = useRef(0);
  const lastObservedTimeRef = useRef<number | null>(null);
  const midrollsShownRef = useRef(0);

  const setBreakSynced = useCallback((next: ActivePlayerAdBreak | null) => {
    activeBreakRef.current = next;
    setActiveBreak(next);
  }, []);

  // Reset per-recording ad state whenever switching recordings or unmounting.
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    resumeCallbackRef.current = null;
    prerollAttemptedRef.current = false;
    watchedSinceLastAdRef.current = 0;
    lastObservedTimeRef.current = null;
    midrollsShownRef.current = 0;
    setBreakSynced(null);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [recordingId, setBreakSynced]);

  // Immediately clear any active ad if user becomes ad-free (e.g., Admin view toggle).
  useEffect(() => {
    if (adFree && activeBreakRef.current) {
      abortRef.current?.abort();
      abortRef.current = null;
      const resume = resumeCallbackRef.current;
      resumeCallbackRef.current = null;
      setBreakSynced(null);
      resume?.();
    }
  }, [adFree, setBreakSynced]);

  const finishAdBreak = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    watchedSinceLastAdRef.current = 0;
    lastObservedTimeRef.current = videoRef.current?.currentTime ?? null;
    const resume = resumeCallbackRef.current;
    resumeCallbackRef.current = null;
    setBreakSynced(null);
    resume?.();
  }, [setBreakSynced, videoRef]);

  const handleVastPlaybackError = useCallback(() => {
    const cur = activeBreakRef.current;
    if (cur && cur.kind === "vast" && cur.allowOverlayFallback) {
      setBreakSynced({
        kind: "overlay",
        slot: cur.slot,
        skipSeconds: cur.skipSeconds,
      });
      return;
    }
    finishAdBreak();
  }, [finishAdBreak, setBreakSynced]);

  const startAdBreak = useCallback(
    (slot: PlayerAdSlot, decision: PlayerAdDecision, onDone: () => void) => {
      abortRef.current?.abort();
      resumeCallbackRef.current = onDone;

      if (decision.tryVast) {
        const controller = new AbortController();
        abortRef.current = controller;
        setBreakSynced({
          kind: "loading",
          slot,
          skipSeconds: decision.skipSeconds,
          allowOverlayFallback: decision.allowOverlayFallback,
        });
        void fetchVastCreative(slot, controller.signal).then((creative) => {
          if (controller.signal.aborted) return;
          abortRef.current = null;
          if (creative) {
            markPlayerAdShown();
            setBreakSynced({
              kind: "vast",
              slot,
              creative,
              skipSeconds: decision.skipSeconds,
              allowOverlayFallback: decision.allowOverlayFallback,
            });
            return;
          }
          if (decision.allowOverlayFallback) {
            markPlayerAdShown();
            setBreakSynced({
              kind: "overlay",
              slot,
              skipSeconds: decision.skipSeconds,
            });
            return;
          }
          finishAdBreak();
        });
        return;
      }

      if (decision.allowOverlayFallback) {
        markPlayerAdShown();
        setBreakSynced({
          kind: "overlay",
          slot,
          skipSeconds: decision.skipSeconds,
        });
        return;
      }

      finishAdBreak();
    },
    [finishAdBreak, setBreakSynced],
  );

  const togglePlayWithAds = useCallback(() => {
    if (activeBreakRef.current) return;

    if (!hasStarted && !loading && !hasError && !adFree && !prerollAttemptedRef.current) {
      const decision = evaluatePlayerAdBreak({
        slot: "preroll",
        adsConfig,
        consent,
        isAdFreeUser: adFree,
      });
      if (decision.eligible) {
        prerollAttemptedRef.current = true;
        startAdBreak("preroll", decision, () => {
          rawTogglePlay();
        });
        return;
      }
    }

    rawTogglePlay();
  }, [adFree, adsConfig, consent, hasError, hasStarted, loading, rawTogglePlay, startAdBreak]);

  // Mid-roll tracker: counts ONLY real continuous playback seconds (ignores scrubbing).
  const midrollMinutes = adsConfig?.player?.midrollMinutes ?? 0;
  useEffect(() => {
    if (adFree || midrollMinutes <= 0 || !isPlaying || activeBreak || duration <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden" || activeBreakRef.current) return;
      const video = videoRef.current;
      if (!video || video.paused || video.ended || video.seeking) return;
      const ct = video.currentTime;
      if (!Number.isFinite(ct)) return;
      const prev = lastObservedTimeRef.current;
      lastObservedTimeRef.current = ct;
      if (prev === null) return;
      const delta = ct - prev;
      // Only count normal forward playback (0.5s..12s per 5s tick, covering up to 2x speed).
      if (delta >= 0.5 && delta <= 12) {
        watchedSinceLastAdRef.current += delta;
      }
      const decision = evaluatePlayerAdBreak({
        slot: "midroll",
        adsConfig,
        consent,
        isAdFreeUser: adFree,
        durationSeconds: duration,
        currentTimeSeconds: ct,
        watchedSecondsSinceLastAd: watchedSinceLastAdRef.current,
        midrollsShown: midrollsShownRef.current,
      });
      if (decision.eligible) {
        midrollsShownRef.current += 1;
        watchedSinceLastAdRef.current = 0;
        video.pause();
        startAdBreak("midroll", decision, () => {
          const el = videoRef.current;
          if (el && el.paused && !el.ended) {
            void el.play().catch(() => {});
          }
        });
      }
    }, 5_000);

    return () => window.clearInterval(timer);
  }, [
    activeBreak,
    adFree,
    adsConfig,
    consent,
    duration,
    isPlaying,
    midrollMinutes,
    startAdBreak,
    videoRef,
  ]);

  return {
    activeBreak,
    togglePlayWithAds,
    finishAdBreak,
    handleVastPlaybackError,
  };
}
