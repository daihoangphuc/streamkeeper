import { memo, useEffect, useState } from "react";
import { AlertTriangle, Play, RotateCcw, Volume2 } from "lucide-react";

import type { PlayerLabels } from "@/components/player/player-types";
import { formatPlayerTime } from "@/components/video-storyboard";
import { cn } from "@/lib/utils";

export const PlayerOverlays = memo(function PlayerOverlays({
  recordingId,
  isAdmin = false,
  hasStarted,
  isEnded,
  controlsShown,
  loading,
  isBuffering,
  isAudioOnly,
  error,
  retrying,
  canSkipFailedSegment,
  failedSegmentEnd,
  seekFeedback,
  isSpeedBoosted = false,
  resumePrompt,
  onTogglePlay,
  onRestartFromZero,
  onDismissResume,
  onRetry,
  onSkipFailedSegment,
  labels,
}: {
  recordingId: string;
  isAdmin?: boolean;
  hasStarted: boolean;
  isEnded: boolean;
  controlsShown: boolean;
  loading: boolean;
  isBuffering: boolean;
  isAudioOnly: boolean;
  error: string | null;
  retrying: boolean;
  canSkipFailedSegment: boolean;
  failedSegmentEnd: number | null;
  seekFeedback: string | null;
  isSpeedBoosted?: boolean;
  resumePrompt: number | null;
  onTogglePlay: () => void;
  onRestartFromZero: () => void;
  onDismissResume: () => void;
  onRetry: () => void;
  onSkipFailedSegment: () => void;
  labels: PlayerLabels;
}) {
  const [bufferingShown, setBufferingShown] = useState(false);
  useEffect(() => {
    if (!isBuffering) {
      setBufferingShown(false);
      return;
    }
    const t = window.setTimeout(() => setBufferingShown(true), 250);
    return () => window.clearTimeout(t);
  }, [isBuffering]);
  return (
    <>
      {isAudioOnly && !loading && !error ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-black/60 px-4 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-white/10 text-white">
            <Volume2 className="h-6 w-6" aria-hidden="true" />
          </div>
          <p dir="auto" className="text-xs font-medium text-white/85">
            {labels.audioOnlyBanner}
          </p>
        </div>
      ) : null}

      {!hasStarted && !loading && !error ? (
        <button
          type="button"
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            onTogglePlay();
          }}
          aria-label={labels.play}
          className={cn(
            "group/play absolute inset-0 z-20 flex cursor-pointer items-center justify-center bg-black/20 transition-colors hover:bg-black/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
            controlsShown && "pb-11 sm:pb-12",
          )}
        >
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary-fill text-primary-fill-foreground shadow-2xl transition-transform group-hover/play:scale-110 group-active/play:scale-95 sm:h-16 sm:w-16">
            <Play
              className="ml-0.5 h-6 w-6 fill-current sm:ml-1 sm:h-8 sm:w-8"
              aria-hidden="true"
            />
          </div>
        </button>
      ) : null}

      {isEnded && !loading && !error ? (
        <button
          type="button"
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            onTogglePlay();
          }}
          aria-label={labels.replay}
          className={cn(
            "group/replay absolute inset-0 z-20 flex cursor-pointer items-center justify-center bg-black/30 transition-colors hover:bg-black/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
            controlsShown && "pb-11 sm:pb-12",
          )}
        >
          <div className="flex flex-col items-center gap-2">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary-fill text-primary-fill-foreground shadow-2xl transition-transform group-hover/replay:scale-110 group-active/replay:scale-95 sm:h-16 sm:w-16">
              <RotateCcw className="h-5 w-5 sm:h-7 sm:w-7" aria-hidden="true" />
            </div>
            <span className="rounded-full bg-black/70 px-3 py-0.5 text-xs font-medium text-white">
              {labels.replay}
            </span>
          </div>
        </button>
      ) : null}

      {loading ? (
        <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center bg-black/60">
          <div dir="auto" className="flex items-center gap-2 font-mono text-[11px] text-white/80">
            <span
              aria-hidden="true"
              className="sk-spinner inline-block h-4 w-4 rounded-full border-2 border-white/25 border-t-primary-fill"
            />{" "}
            {labels.fetchingUrl}
          </div>
        </div>
      ) : null}

      {isBuffering && !loading && hasStarted && bufferingShown ? (
        <div
          role="status"
          aria-label={labels.bufferingAria}
          className="pointer-events-none absolute inset-0 z-20 grid place-items-center bg-black/30"
        >
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-black/70 shadow-xl ring-1 ring-white/15">
            <span
              aria-hidden="true"
              className="sk-spinner block h-7 w-7 rounded-full border-[3px] border-white/25 border-t-primary-fill"
            />
          </div>
        </div>
      ) : null}

      {isSpeedBoosted ? (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none absolute inset-x-0 top-3 z-30 flex justify-center"
        >
          <div
            dir="auto"
            className="rounded-full bg-black/75 px-3 py-1 font-mono text-xs font-semibold text-white shadow-lg ring-1 ring-white/15 backdrop-blur-sm"
          >
            {labels.speedBoost2x}
          </div>
        </div>
      ) : null}

      {seekFeedback ? (
        <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center">
          <div
            dir="auto"
            className="animate-in fade-in zoom-in-95 rounded-full bg-black/75 px-4 py-2 font-mono text-sm font-semibold text-white shadow-xl backdrop-blur-sm duration-150"
          >
            {seekFeedback}
          </div>
        </div>
      ) : null}

      {resumePrompt !== null && !loading && !error ? (
        <div
          dir="auto"
          className="absolute left-2.5 right-2.5 top-2.5 z-30 flex flex-wrap items-center gap-2 rounded-xl bg-black/85 px-3 py-1.5 text-xs text-white shadow-xl ring-1 ring-white/15 backdrop-blur-sm sm:bottom-16 sm:left-4 sm:right-auto sm:top-auto sm:rounded-full"
        >
          <span className="tabular-nums">
            {labels.resumeFrom} <bdi dir="ltr">{formatPlayerTime(resumePrompt)}</bdi>
          </span>
          <button
            type="button"
            onClick={(event) => {
              if (event.detail > 0) event.currentTarget.blur();
              onRestartFromZero();
            }}
            className="rounded-full bg-white/15 px-2.5 py-1 text-[11px] font-medium hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            {labels.watchFromStart}
          </button>
          <button
            type="button"
            onClick={onDismissResume}
            aria-label={labels.dismissResume}
            className="touch-expand ms-auto rounded-full px-1.5 text-white/75 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:ms-0"
          >
            ×
          </button>
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          aria-live="polite"
          className="absolute inset-0 z-40 grid place-items-center bg-black/80 px-4 text-center sm:px-6"
        >
          <div className="max-w-md" dir="auto">
            <AlertTriangle className="mx-auto h-5 w-5 text-primary-fill" aria-hidden="true" />
            <div className="mt-2 text-xs font-medium text-white">{error}</div>
            {isAdmin ? (
              <div dir="ltr" className="mt-1 break-all font-mono text-[10px] text-white/65">
                GET /api/v1/recordings/{recordingId}/playback
              </div>
            ) : null}
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              <button
                type="button"
                disabled={retrying}
                onClick={onRetry}
                className="touch-44 rounded-full bg-primary-fill px-4 py-1.5 text-xs font-semibold text-primary-fill-foreground hover:bg-primary-fill-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                {retrying ? labels.retrying : labels.retry}
              </button>
              {canSkipFailedSegment && failedSegmentEnd !== null ? (
                <button
                  type="button"
                  disabled={retrying}
                  onClick={onSkipFailedSegment}
                  className="touch-44 rounded-full border border-white/30 px-4 py-1.5 text-xs font-semibold text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {labels.skipFailedSegment}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
});

export const PlayerFooterBar = memo(function PlayerFooterBar({
  pipSupported,
  bufferedPct,
  ttffMs,
  isAdmin = false,
  labels,
}: {
  pipSupported: boolean;
  bufferedPct: number;
  ttffMs: number | null;
  isAdmin?: boolean;
  labels: PlayerLabels;
}) {
  return (
    <div
      dir="auto"
      className={cn(
        "items-center justify-between gap-2 border-t border-white/12 bg-brand-obsidian px-3 py-1.5 text-[11px] text-white/80",
        isAdmin ? "flex" : "hidden md:flex",
      )}
    >
      <div className="hidden flex-wrap items-center gap-3 font-mono md:flex">
        <span>
          <kbd className="rounded border border-white/20 bg-white/10 px-1 text-white">←</kbd>{" "}
          <kbd className="rounded border border-white/20 bg-white/10 px-1 text-white">→</kbd>{" "}
          {labels.seekUnit5}
        </span>
        <span>
          <kbd className="rounded border border-white/20 bg-white/10 px-1 text-white">J</kbd>{" "}
          <kbd className="rounded border border-white/20 bg-white/10 px-1 text-white">L</kbd>{" "}
          {labels.seekUnit10}
        </span>
        <span>
          <kbd className="rounded border border-white/20 bg-white/10 px-1 text-white">0-9</kbd>{" "}
          {labels.jumpPct}
        </span>
        <span>
          <kbd className="rounded border border-white/20 bg-white/10 px-1 text-white">
            {labels.spaceKey}
          </kbd>{" "}
          {labels.playPauseKey}
        </span>
        <span>
          <kbd className="rounded border border-white/20 bg-white/10 px-1 text-white">↑</kbd>{" "}
          <kbd className="rounded border border-white/20 bg-white/10 px-1 text-white">↓</kbd>{" "}
          {labels.volumeKey}
        </span>
        <span>
          <kbd className="rounded border border-white/20 bg-white/10 px-1 text-white">F</kbd>{" "}
          {labels.fullscreenKey}
        </span>
        {pipSupported ? (
          <span>
            <kbd className="rounded border border-white/20 bg-white/10 px-1 text-white">I</kbd>{" "}
            {labels.pipKey}
          </span>
        ) : null}
        <span>
          <kbd className="rounded border border-white/20 bg-white/10 px-1 text-white">M</kbd>{" "}
          {labels.muteKey}
        </span>
      </div>
      {isAdmin ? (
        <div dir="ltr" className="ms-auto flex items-center gap-2 font-mono tabular-nums">
          {bufferedPct > 0 ? (
            <span title={labels.bufferTitle}>buf {bufferedPct.toFixed(0)}%</span>
          ) : null}
          {ttffMs !== null ? (
            <span
              title={labels.ttffTitle}
              className={ttffMs < 1000 ? "text-status-live" : "text-primary-fill"}
            >
              TTFF {(ttffMs / 1000).toFixed(2)}s
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
