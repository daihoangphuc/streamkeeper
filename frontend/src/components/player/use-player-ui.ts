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

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPseudoFullscreen, setIsPseudoFullscreen] = useState(false);
  const [pipSupported, setPipSupported] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubPct, setScrubPct] = useState<number | null>(null);
  const [seekFeedback, setSeekFeedback] = useState<string | null>(null);

  useEffect(() => {
    setPipSupported(typeof document !== "undefined" && Boolean(document.pictureInPictureEnabled));
    return () => {
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
      if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current);
      if (seekTimerRef.current !== null) window.clearTimeout(seekTimerRef.current);
    };
  }, []);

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
  }, []);

  const revealControls = useCallback(() => {
    const now = performance.now();
    if (controlsVisible && now - lastRevealAtRef.current < 250) {
      return;
    }
    lastRevealAtRef.current = now;
    if (!controlsVisible) setControlsVisible(true);
    scheduleControlsHide();
  }, [controlsVisible, scheduleControlsHide]);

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
  }, [isPlaying, isScrubbing, isBuffering, hasError, isEnded, scheduleControlsHide]);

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
    },
    [showControls],
  );

  const handleVideoClick = useCallback(
    (event: React.MouseEvent<HTMLVideoElement>) => {
      if (lastPointerTypeRef.current === "touch") {
        if (controlsHiddenOnTouchDownRef.current) {
          controlsHiddenOnTouchDownRef.current = false;
          revealControls();
          return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        const relX = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
        const zone: "left" | "center" | "right" =
          relX < 0.33 ? "left" : relX > 0.67 ? "right" : "center";
        const now = Date.now();
        const prevTap = lastTouchTapRef.current;
        if (prevTap && now - prevTap.at <= 280 && prevTap.zone === zone && zone !== "center") {
          lastTouchTapRef.current = null;
          if (clickTimerRef.current !== null) {
            window.clearTimeout(clickTimerRef.current);
            clickTimerRef.current = null;
          }
          onSeekBy(zone === "left" ? -10 : 10);
          return;
        }
        lastTouchTapRef.current = { at: now, zone };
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
        }, 220);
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
    [isPlaying, onSeekBy, onTogglePlay, revealControls],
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
    scrubPct,
    setScrubPct,
    seekFeedback,
    revealControls,
    showSeekFeedback,
    toggleFullscreen,
    togglePip,
    handleVideoPointerDown,
    handleVideoClick,
    handleVideoDoubleClick,
  };
}
