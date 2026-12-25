import { type PointerEvent, type RefObject, useCallback, useEffect, useRef, useState } from "react";

type WebkitVideoElement = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
};

type WebkitPlayerElement = HTMLDivElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

type WebkitDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

export function usePlayerUi({
  playerRef,
  videoRef,
  isPlaying,
  isBuffering,
  hasError,
  isEnded,
  onTogglePlay,
  onSeekBy,
}: {
  playerRef: RefObject<HTMLDivElement | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  isPlaying: boolean;
  isBuffering: boolean;
  hasError: boolean;
  isEnded: boolean;
  onTogglePlay: () => void;
  onSeekBy: (deltaSec: number) => void;
}) {
  const hideTimerRef = useRef<number | null>(null);
  const lastRevealAtRef = useRef(0);
  const clickTimerRef = useRef<number | null>(null);
  const seekTimerRef = useRef<number | null>(null);
  const canAutoHideRef = useRef(false);
  const lastPointerTypeRef = useRef<string>("mouse");
  const controlsHiddenOnTouchDownRef = useRef(false);
  const lastTouchTapRef = useRef<{ at: number; zone: "left" | "center" | "right" } | null>(null);
  const speedBoostTimerRef = useRef<number | null>(null);
  const speedBoostRestoreRateRef = useRef<number | null>(null);
  const suppressNextClickRef = useRef(false);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPseudoFullscreen, setIsPseudoFullscreen] = useState(false);
  const [pipSupported, setPipSupported] = useState(false);
  const [controlsVisible, setControlsVisibleState] = useState(true);
  const controlsVisibleRef = useRef(true);
  const setControlsVisible = useCallback((next: boolean) => {
    controlsVisibleRef.current = next;
    setControlsVisibleState(next);
  }, []);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [isSpeedBoosted, setIsSpeedBoosted] = useState(false);
  const [seekFeedback, setSeekFeedback] = useState<string | null>(null);

  const endSpeedBoost = useCallback(() => {
    if (speedBoostTimerRef.current !== null) {
      window.clearTimeout(speedBoostTimerRef.current);
      speedBoostTimerRef.current = null;
    }
    if (speedBoostRestoreRateRef.current !== null) {
      const prevRate = speedBoostRestoreRateRef.current;
      speedBoostRestoreRateRef.current = null;
      if (videoRef.current) {
        videoRef.current.playbackRate = prevRate;
      }
      setIsSpeedBoosted(false);
    }
  }, [videoRef]);

  useEffect(() => {
    setPipSupported(typeof document !== "undefined" && Boolean(document.pictureInPictureEnabled));
    return () => {
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
      if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current);
      if (seekTimerRef.current !== null) window.clearTimeout(seekTimerRef.current);
      if (speedBoostTimerRef.current !== null) window.clearTimeout(speedBoostTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isSpeedBoosted) return;
    window.addEventListener("pointerup", endSpeedBoost);
    window.addEventListener("pointercancel", endSpeedBoost);
    window.addEventListener("blur", endSpeedBoost);
    return () => {
      window.removeEventListener("pointerup", endSpeedBoost);
      window.removeEventListener("pointercancel", endSpeedBoost);
      window.removeEventListener("blur", endSpeedBoost);
    };
  }, [endSpeedBoost, isSpeedBoosted]);

  const scheduleControlsHide = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (!canAutoHideRef.current) return;
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      if (canAutoHideRef.current) {
        setControlsVisible(false);
      }
    }, 2500);
  }, [setControlsVisible]);

  const revealControls = useCallback(() => {
    const now = performance.now();
    if (controlsVisibleRef.current && now - lastRevealAtRef.current < 250) {
      return;
    }
    lastRevealAtRef.current = now;
    if (!controlsVisibleRef.current) setControlsVisible(true);
    scheduleControlsHide();
  }, [scheduleControlsHide, setControlsVisible]);

  const showSeekFeedback = useCallback((text: string) => {
    if (seekTimerRef.current !== null) window.clearTimeout(seekTimerRef.current);
    setSeekFeedback(text);
    seekTimerRef.current = window.setTimeout(() => {
      seekTimerRef.current = null;
      setSeekFeedback(null);
    }, 700);
  }, []);

  useEffect(() => {
    const canHide = isPlaying && !isScrubbing && !isBuffering && !hasError && !isEnded;
    canAutoHideRef.current = canHide;
    setControlsVisible(true);
    if (canHide) {
      scheduleControlsHide();
    } else if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, [
    isPlaying,
    isScrubbing,
    isBuffering,
    hasError,
    isEnded,
    scheduleControlsHide,
    setControlsVisible,
  ]);

  const toggleFullscreenAsync = useCallback(async () => {
    revealControls();
    const doc = document as WebkitDocument;
    const video = videoRef.current as WebkitVideoElement | null;
    const container = playerRef.current as WebkitPlayerElement | null;

    if (isPseudoFullscreen) {
      setIsPseudoFullscreen(false);
      return;
    }

    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      try {
        if (doc.exitFullscreen) await doc.exitFullscreen();
        else if (doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
      } catch {
        /* ignore exit failure */
      }
      return;
    }

    if (video?.webkitDisplayingFullscreen && video.webkitExitFullscreen) {
      try {
        video.webkitExitFullscreen();
      } catch {
        /* ignore exit failure */
      }
      return;
    }

    if (container?.requestFullscreen) {
      try {
        await container.requestFullscreen();
        return;
      } catch {
        /* fall back to webkit or pseudo fullscreen */
      }
    } else if (container?.webkitRequestFullscreen) {
      try {
        await container.webkitRequestFullscreen();
        return;
      } catch {
        /* fall back */
      }
    }

    if (video?.webkitEnterFullscreen) {
      try {
        video.webkitEnterFullscreen();
        return;
      } catch {
        /* fall back to CSS pseudo-fullscreen */
      }
    }

    setIsPseudoFullscreen(true);
  }, [isPseudoFullscreen, playerRef, revealControls, videoRef]);

  const toggleFullscreen = useCallback(() => {
    void toggleFullscreenAsync();
  }, [toggleFullscreenAsync]);

  const togglePip = useCallback(() => {
    const video = videoRef.current;
    if (!video || typeof document === "undefined" || !document.pictureInPictureEnabled) return;
    revealControls();
    if (document.pictureInPictureElement) {
      void document.exitPictureInPicture().catch(() => {});
    } else {
      void video.requestPictureInPicture().catch(() => {});
    }
  }, [videoRef, revealControls]);

  useEffect(() => {
    const doc = document as WebkitDocument;
    const video = videoRef.current as WebkitVideoElement | null;
    const onFullscreenChange = () => {
      const active = Boolean(
        doc.fullscreenElement || doc.webkitFullscreenElement || video?.webkitDisplayingFullscreen,
      );
      setIsFullscreen(active);
      revealControls();
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onFullscreenChange);
    video?.addEventListener("webkitbeginfullscreen", onFullscreenChange);
    video?.addEventListener("webkitendfullscreen", onFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
      video?.removeEventListener("webkitbeginfullscreen", onFullscreenChange);
      video?.removeEventListener("webkitendfullscreen", onFullscreenChange);
    };
  }, [revealControls, videoRef]);

  useEffect(() => {
    if (!isPseudoFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsPseudoFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isPseudoFullscreen]);

  const showControls =
    controlsVisible || !isPlaying || isScrubbing || isBuffering || hasError || isEnded;

  const handleVideoPointerDown = useCallback(
    (event: PointerEvent<HTMLVideoElement>) => {
      lastPointerTypeRef.current = event.pointerType || "mouse";
      controlsHiddenOnTouchDownRef.current = !showControls;
      suppressNextClickRef.current = false;
      if (event.button !== 0 && event.pointerType === "mouse") return;
      if (!isPlaying || isEnded || hasError) return;
      if (speedBoostTimerRef.current !== null) {
        window.clearTimeout(speedBoostTimerRef.current);
      }
      speedBoostTimerRef.current = window.setTimeout(() => {
        speedBoostTimerRef.current = null;
        const video = videoRef.current;
        if (!video || video.paused || video.ended) return;
        speedBoostRestoreRateRef.current = video.playbackRate;
        video.playbackRate = 2;
        suppressNextClickRef.current = true;
        setIsSpeedBoosted(true);
      }, 350);
    },
    [hasError, isEnded, isPlaying, showControls, videoRef],
  );

  const handleVideoPointerEnd = useCallback(() => {
    endSpeedBoost();
  }, [endSpeedBoost]);

  const handleVideoClick = useCallback(
    (event: React.MouseEvent<HTMLVideoElement>) => {
      endSpeedBoost();
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      if (lastPointerTypeRef.current === "touch") {
        const rect = event.currentTarget.getBoundingClientRect();
        const relX = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
        const zone: "left" | "center" | "right" =
          relX < 0.33 ? "left" : relX > 0.67 ? "right" : "center";
        const now = Date.now();
        const prevTap = lastTouchTapRef.current;
        const wasHidden = controlsHiddenOnTouchDownRef.current;
        controlsHiddenOnTouchDownRef.current = false;
        if (prevTap && now - prevTap.at <= 280 && prevTap.zone === zone && zone !== "center") {
          lastTouchTapRef.current = { at: now, zone };
          if (clickTimerRef.current !== null) {
            window.clearTimeout(clickTimerRef.current);
            clickTimerRef.current = null;
          }
          revealControls();
          onSeekBy(zone === "left" ? -10 : 10);
          return;
        }
        lastTouchTapRef.current = { at: now, zone };
        if (wasHidden) {
          revealControls();
          return;
        }
        if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current);
        if (!isPlaying) {
          revealControls();
          onTogglePlay();
          return;
        }
        clickTimerRef.current = window.setTimeout(() => {
          clickTimerRef.current = null;
          if (hideTimerRef.current !== null) {
            window.clearTimeout(hideTimerRef.current);
            hideTimerRef.current = null;
          }
          setControlsVisible(false);
        }, 300);
        return;
      }
      revealControls();
      if (clickTimerRef.current !== null) {
        window.clearTimeout(clickTimerRef.current);
      }
      clickTimerRef.current = window.setTimeout(() => {
        clickTimerRef.current = null;
        onTogglePlay();
      }, 180);
    },
    [endSpeedBoost, isPlaying, onSeekBy, onTogglePlay, revealControls, setControlsVisible],
  );

  const handleVideoDoubleClick = useCallback(() => {
    if (lastPointerTypeRef.current === "touch") return;
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    toggleFullscreen();
  }, [toggleFullscreen]);

  return {
    isFullscreen: isFullscreen || isPseudoFullscreen,
    pipSupported,
    showControls,
    setControlsVisible,
    isScrubbing,
    setIsScrubbing,
    isSpeedBoosted,
    seekFeedback,
    revealControls,
    showSeekFeedback,
    toggleFullscreen,
    togglePip,
    handleVideoPointerDown,
    handleVideoPointerEnd,
    handleVideoClick,
    handleVideoDoubleClick,
  };
}
