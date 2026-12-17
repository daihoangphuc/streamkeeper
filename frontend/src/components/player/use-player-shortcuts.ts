import { type RefObject, useEffect } from "react";

import type { PlayerLabels } from "@/components/player/player-types";
import { PLAYER_PLAYBACK_RATES } from "@/lib/player-prefs";

const DIGIT_CODE_RE = /^Digit([0-9])$/;
const INTERACTIVE_OUTSIDE_SELECTOR =
  'a[href], button, [role="button"], [role="checkbox"], [role="combobox"], [role="slider"], [role="tab"], [role="menuitem"], summary';

export function usePlayerShortcuts({
  playerRef,
  videoRef,
  volumeRef,
  mutedRef,
  playbackRateRef,
  seekToSecondsRef,
  togglePlay,
  seekBy,
  toggleFullscreen,
  togglePip,
  applyVolume,
  applyMuted,
  applyPlaybackRate,
  revealControls,
  showSeekFeedback,
  labels,
  disabled = false,
}: {
  playerRef: RefObject<HTMLDivElement | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  volumeRef: RefObject<number>;
  mutedRef: RefObject<boolean>;
  playbackRateRef: RefObject<number>;
  seekToSecondsRef: RefObject<(targetSec: number) => void>;
  togglePlay: () => void;
  seekBy: (deltaSec: number) => void;
  toggleFullscreen: () => void;
  togglePip: () => void;
  applyVolume: (vol: number) => void;
  applyMuted: (muted: boolean) => void;
  applyPlaybackRate: (rate: number) => void;
  revealControls: () => void;
  showSeekFeedback: (text: string) => void;
  labels: PlayerLabels;
  disabled?: boolean;
}) {
  useEffect(() => {
    if (disabled) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]',
        )
      ) {
        return;
      }
      const activeEl = document.activeElement as HTMLElement | null;
      const targetEl = e.target as HTMLElement | null;
      const activeTag = activeEl?.tagName;
      const targetTag = targetEl?.tagName;
      const isFormTarget =
        activeTag === "INPUT" ||
        activeTag === "TEXTAREA" ||
        activeTag === "SELECT" ||
        activeEl?.isContentEditable ||
        targetTag === "INPUT" ||
        targetTag === "TEXTAREA" ||
        targetTag === "SELECT" ||
        targetEl?.isContentEditable;
      if (isFormTarget) return;

      const focusInsidePlayer = Boolean(activeEl && playerRef.current?.contains(activeEl));
      const interactiveOutside =
        !focusInsidePlayer &&
        Boolean(
          activeEl?.closest(INTERACTIVE_OUTSIDE_SELECTOR) ||
          (targetEl &&
            !playerRef.current?.contains(targetEl) &&
            targetEl.closest(INTERACTIVE_OUTSIDE_SELECTOR)),
        );
      if (interactiveOutside) return;

      const video = videoRef.current;
      if (!video) return;

      switch (e.code) {
        case "Space":
        case "KeyK":
          e.preventDefault();
          togglePlay();
          break;
        case "ArrowLeft":
          e.preventDefault();
          seekBy(-5);
          break;
        case "ArrowRight":
          e.preventDefault();
          seekBy(5);
          break;
        case "KeyJ":
          e.preventDefault();
          seekBy(-10);
          break;
        case "KeyL":
          e.preventDefault();
          seekBy(10);
          break;
        case "ArrowUp": {
          if (!focusInsidePlayer && !document.fullscreenElement) break;
          e.preventDefault();
          const nextVol = Math.min(1, Number((volumeRef.current + 0.05).toFixed(2)));
          applyVolume(nextVol);
          revealControls();
          showSeekFeedback(`${labels.volume} ${Math.round(nextVol * 100)}%`);
          break;
        }
        case "ArrowDown": {
          if (!focusInsidePlayer && !document.fullscreenElement) break;
          e.preventDefault();
          const nextVol = Math.max(0, Number((volumeRef.current - 0.05).toFixed(2)));
          applyVolume(nextVol);
          revealControls();
          showSeekFeedback(
            nextVol === 0 ? labels.mutedFeedback : `${labels.volume} ${Math.round(nextVol * 100)}%`,
          );
          break;
        }
        case "KeyF":
          e.preventDefault();
          toggleFullscreen();
          break;
        case "KeyI":
          if (!e.shiftKey) {
            e.preventDefault();
            togglePip();
          }
          break;
        case "KeyM": {
          e.preventDefault();
          const nextMuted = !mutedRef.current;
          applyMuted(nextMuted);
          revealControls();
          showSeekFeedback(nextMuted ? labels.mutedFeedback : labels.unmutedFeedback);
          break;
        }
        case "Comma":
        case "Period": {
          if (!e.shiftKey) break;
          e.preventDefault();
          const idx = PLAYER_PLAYBACK_RATES.indexOf(
            playbackRateRef.current as (typeof PLAYER_PLAYBACK_RATES)[number],
          );
          const curIdx = idx >= 0 ? idx : PLAYER_PLAYBACK_RATES.indexOf(1);
          const nextIdx =
            e.code === "Period"
              ? Math.min(PLAYER_PLAYBACK_RATES.length - 1, curIdx + 1)
              : Math.max(0, curIdx - 1);
          const nextRate = PLAYER_PLAYBACK_RATES[nextIdx];
          applyPlaybackRate(nextRate);
          revealControls();
          showSeekFeedback(`${nextRate}×`);
          break;
        }
        default: {
          if (e.shiftKey) break;
          const m = e.code.match(DIGIT_CODE_RE);
          if (m && Number.isFinite(video.duration) && video.duration > 0) {
            e.preventDefault();
            const digit = Number(m[1]);
            const pct = digit * 10;
            const targetSec = (digit / 10) * video.duration;
            seekToSecondsRef.current(targetSec);
            revealControls();
            showSeekFeedback(`${pct}%`);
          }
          break;
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    playerRef,
    videoRef,
    volumeRef,
    mutedRef,
    playbackRateRef,
    seekToSecondsRef,
    togglePlay,
    seekBy,
    toggleFullscreen,
    togglePip,
    applyVolume,
    applyMuted,
    applyPlaybackRate,
    revealControls,
    showSeekFeedback,
    labels,
    disabled,
  ]);
}
