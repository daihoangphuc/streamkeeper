import { Suspense, lazy, useCallback, useEffect, useMemo, useRef } from "react";

import { PlayerControls } from "@/components/player/player-controls";
import { PlayerFooterBar, PlayerOverlays } from "@/components/player/player-overlays";
import { PlayerTimeline } from "@/components/player/player-timeline";
import { getPlayerLabels, type RecordingPlayerProps } from "@/components/player/player-types";
import { useHlsPlayer } from "@/components/player/use-hls-player";
import { usePlayerAdBreak } from "@/components/player/use-player-ad-break";
import { usePlayerShortcuts } from "@/components/player/use-player-shortcuts";
import { usePlayerUi } from "@/components/player/use-player-ui";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const LazyPlayerAdOverlay = lazy(() =>
  import("@/components/player/player-ad-overlay").then((m) => ({ default: m.PlayerAdOverlay })),
);

/**
 * Trinh phat cho trang chi tiet ban ghi.
 *
 * Luong dung:
 *  1. GET /api/v1/recordings/{id}/playback (co Bearer) -> {url, format}
 *  2. format === "hls" -> hls.js (hoac HLS native tren Safari/iOS)
 *     format khac      -> gan thang vao <video src>
 */
export function RecordingPlayer({
  recordingId,
  poster,
  initialSource,
  initialSourcePending,
  storyboardUrl,
  title,
  artist,
  isAdmin = false,
  adFree,
  billingVisible = false,
  onDurationResolved,
  className,
}: RecordingPlayerProps) {
  const tr = useT();
  const labels = useMemo(() => getPlayerLabels(tr), [tr]);
  const playerRef = useRef<HTMLDivElement | null>(null);

  // Ref proxies break the mutual recursion between useHlsPlayer (needs UI feedback)
  // and usePlayerUi (needs play/seek callbacks and player states).
  const revealRef = useRef<() => void>(() => {});
  const feedbackRef = useRef<(text: string) => void>(() => {});
  const stableReveal = useCallback(() => revealRef.current(), []);
  const stableFeedback = useCallback((t: string) => feedbackRef.current(t), []);

  const controlsShownStateRef = useRef(true);

  const player = useHlsPlayer({
    recordingId,
    poster,
    initialSource,
    initialSourcePending,
    storyboardUrl,
    title,
    artist,
    isAdmin,
    onDurationResolved,
    revealControls: stableReveal,
    showSeekFeedback: stableFeedback,
    playLabel: labels.playShort,
    replayLabel: labels.replay,
    pauseLabel: labels.pause,
    controlsShownRef: controlsShownStateRef,
  });

  const adBreak = usePlayerAdBreak({
    recordingId,
    adFree: adFree ?? isAdmin,
    videoRef: player.videoRef,
    hasStarted: player.hasStarted,
    isPlaying: player.isPlaying,
    loading: player.loading,
    hasError: Boolean(player.error),
    duration: player.duration,
    rawTogglePlay: player.togglePlay,
  });

  const ui = usePlayerUi({
    playerRef,
    videoRef: player.videoRef,
    isPlaying: player.isPlaying,
    isBuffering: player.isBuffering,
    hasError: Boolean(player.error),
    isEnded: player.isEnded,
    onTogglePlay: adBreak.togglePlayWithAds,
    onSeekBy: player.seekBy,
  });

  useEffect(() => {
    controlsShownStateRef.current = ui.showControls;
  }, [ui.showControls]);

  useEffect(() => {
    revealRef.current = ui.revealControls;
    feedbackRef.current = ui.showSeekFeedback;
  }, [ui.revealControls, ui.showSeekFeedback]);

  usePlayerShortcuts({
    playerRef,
    videoRef: player.videoRef,
    volumeRef: player.volumeRef,
    mutedRef: player.mutedRef,
    playbackRateRef: player.playbackRateRef,
    seekToSecondsRef: player.seekToSecondsRef,
    togglePlay: adBreak.togglePlayWithAds,
    seekBy: player.seekBy,
    toggleFullscreen: ui.toggleFullscreen,
    togglePip: ui.togglePip,
    applyVolume: player.applyVolume,
    applyMuted: player.applyMuted,
    applyPlaybackRate: player.applyPlaybackRate,
    revealControls: ui.revealControls,
    showSeekFeedback: ui.showSeekFeedback,
    labels,
    disabled: Boolean(adBreak.activeBreak),
  });

  const { retryPlayback } = player;
  const handleRetry = useCallback(() => retryPlayback(), [retryPlayback]);
  const { handleVideoPointerEnd, isScrubbing, setControlsVisible } = ui;
  const isPlaying = player.isPlaying;
  const isEnded = player.isEnded;
  const hasError = Boolean(player.error);
  const handleMouseLeave = useCallback(() => {
    handleVideoPointerEnd();
    if (isPlaying && !isScrubbing && !isEnded && !hasError) {
      setControlsVisible(false);
    }
  }, [handleVideoPointerEnd, hasError, isEnded, isPlaying, isScrubbing, setControlsVisible]);

  return (
    <div
      ref={playerRef}
      dir="ltr"
      onPointerMove={ui.revealControls}
      onPointerDown={ui.revealControls}
      onMouseLeave={handleMouseLeave}
      className={cn(
        "relative flex w-full flex-col overflow-hidden bg-brand-obsidian",
        ui.isFullscreen && "fixed inset-0 z-50 h-dvh w-screen",
      )}
    >
      <div
        className={cn(
          "relative flex w-full items-center justify-center overflow-hidden bg-brand-obsidian",
          ui.isFullscreen ? "min-h-0 flex-1" : "aspect-video",
          player.isPlaying && !ui.showControls && "cursor-none",
          className,
        )}
        style={ui.isFullscreen ? undefined : { aspectRatio: "16 / 9" }}
      >
        <video
          ref={player.videoRef}
          width={1280}
          height={720}
          controls={false}
          playsInline
          preload="metadata"
          poster={player.hasStarted || player.error ? (player.posterUrl ?? undefined) : undefined}
          onPointerDown={ui.handleVideoPointerDown}
          onPointerUp={ui.handleVideoPointerEnd}
          onPointerCancel={ui.handleVideoPointerEnd}
          onClick={ui.handleVideoClick}
          onDoubleClick={ui.handleVideoDoubleClick}
          className="m-auto block h-full max-h-full w-full max-w-full bg-brand-obsidian object-contain"
        />

        {!player.hasStarted && !player.error && player.posterUrl ? (
          <img
            src={player.posterUrl}
            alt=""
            width={1280}
            height={720}
            loading="eager"
            fetchPriority="high"
            decoding="async"
            draggable={false}
            referrerPolicy="no-referrer"
            className="pointer-events-none absolute inset-0 z-10 h-full w-full object-contain"
          />
        ) : null}

        <PlayerOverlays
          recordingId={recordingId}
          isAdmin={isAdmin}
          hasStarted={player.hasStarted}
          isEnded={player.isEnded}
          controlsShown={ui.showControls && !player.loading && !player.error}
          loading={player.loading}
          isBuffering={player.isBuffering}
          isAudioOnly={player.isAudioOnly}
          error={player.error}
          retrying={player.retrying}
          canSkipFailedSegment={player.canSkipFailedSegment}
          failedSegmentEnd={player.failedSegmentEndRef.current}
          seekFeedback={ui.seekFeedback}
          isSpeedBoosted={ui.isSpeedBoosted}
          resumePrompt={player.resumePrompt}
          onTogglePlay={adBreak.togglePlayWithAds}
          onRestartFromZero={player.restartFromZero}
          onDismissResume={player.dismissResumePrompt}
          onRetry={handleRetry}
          onSkipFailedSegment={player.skipFailedSegment}
          labels={labels}
        />

        {adBreak.activeBreak ? (
          <Suspense fallback={null}>
            <LazyPlayerAdOverlay
              activeBreak={adBreak.activeBreak}
              initialMuted={player.isMuted}
              initialVolume={player.volume}
              billingVisible={billingVisible}
              onComplete={adBreak.finishAdBreak}
              onVastErrorFallback={adBreak.handleVastPlaybackError}
            />
          </Suspense>
        ) : null}

        {!player.loading && !player.error && !adBreak.activeBreak ? (
          <div
            className={cn(
              "absolute inset-x-0 bottom-0 z-30 flex flex-col gap-0.5 bg-gradient-to-t from-black/95 via-black/70 to-transparent px-2.5 pb-1.5 pt-6 text-white transition-opacity duration-200 sm:gap-1 sm:px-4 sm:pb-3 sm:pt-10",
              ui.isFullscreen && "safe-bottom",
              ui.showControls ? "opacity-100" : "pointer-events-none opacity-0",
            )}
          >
            <PlayerTimeline
              videoRef={player.videoRef}
              timeDisplayRef={player.timeDisplayRef}
              currentTimeRef={player.currentTimeRef}
              pendingSeekRef={player.pendingSeekRef}
              isScrubbingRef={player.isScrubbingRef}
              seekToSecondsRef={player.seekToSecondsRef}
              sendSeekHintRef={player.sendSeekHintRef}
              scheduleHoverSeekHintRef={player.scheduleHoverSeekHintRef}
              cancelHoverSeekHintRef={player.cancelHoverSeekHintRef}
              duration={player.duration}
              bufferedPct={player.bufferedPct}
              bufferedRanges={player.bufferedRanges}
              effectivePlayedPct={player.playedPct}
              isPlaying={player.isPlaying}
              controlsShown={ui.showControls}
              audioOnlyRanges={player.audioOnlyRanges}
              isScrubbing={ui.isScrubbing}
              setIsScrubbing={ui.setIsScrubbing}
              story={player.story}
              posterUrl={player.posterUrl}
              seekBy={player.seekBy}
              revealControls={ui.revealControls}
              labels={labels}
            />

            <PlayerControls
              timeDisplayRef={player.timeDisplayRef}
              mutedRef={player.mutedRef}
              isPlaying={player.isPlaying}
              duration={player.duration}
              isMuted={player.isMuted}
              volume={player.volume}
              playbackRate={player.playbackRate}
              qualityLevels={player.qualityLevels}
              qualityChoice={player.qualityChoice}
              onApplyQualityLevel={player.applyQualityLevel}
              pipSupported={ui.pipSupported}
              isAudioOnly={player.isAudioOnly}
              isPip={player.isPip}
              isFullscreen={ui.isFullscreen}
              onTogglePlay={adBreak.togglePlayWithAds}
              onApplyMuted={player.applyMuted}
              onApplyVolume={player.applyVolume}
              onApplyPlaybackRate={player.applyPlaybackRate}
              onTogglePip={ui.togglePip}
              onToggleFullscreen={ui.toggleFullscreen}
              onRevealControls={ui.revealControls}
              labels={labels}
            />
          </div>
        ) : null}
      </div>

      {!ui.isFullscreen ? (
        <PlayerFooterBar
          pipSupported={ui.pipSupported}
          bufferedPct={player.bufferedPct}
          ttffMs={player.ttffMs}
          isAdmin={isAdmin}
          labels={labels}
        />
      ) : null}
    </div>
  );
}
