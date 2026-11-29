import { type PointerEvent, type RefObject, useCallback, useEffect, useRef, useState } from "react";

import type { HoverPreview } from "@/components/player/player-types";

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
  const clickTimerRef = useRef<number | null>(null);
  const seekTimerRef = useRef<number | null>(null);
  const canAutoHideRef = useRef(false);
  const lastPointerTypeRef = useRef<string>("mouse");
  const controlsHiddenOnTouchDownRef = useRef(false);
  const lastTouchTapRef = useRef<{ at: number; zone: "left" | "center" | "right" } | null>(null);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pipSupported, setPipSupported] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubPct, setScrubPct] = useState<number | null>(null);
  const [hoverPreview, setHoverPreview] = useState<HoverPreview | null>(null);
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
    setControlsVisible(true);
    scheduleControlsHide();
  }, [scheduleControlsHide]);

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

  const toggleFullscreen = useCallback(() => {
    revealControls();
    if (!document.fullscreenElement) {
      void playerRef.current?.requestFullscreen?.();
    } else {
      void document.exitFullscreen?.();
    }
  }, [playerRef, revealControls]);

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
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
      revealControls();
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, [revealControls]);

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
        revealControls();
        if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current);
        clickTimerRef.current = window.setTimeout(() => {
          clickTimerRef.current = null;
          onTogglePlay();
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
    [onSeekBy, onTogglePlay, revealControls],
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
    isFullscreen,
    pipSupported,
    showControls,
    setControlsVisible,
    isScrubbing,
    setIsScrubbing,
    scrubPct,
    setScrubPct,
    hoverPreview,
    setHoverPreview,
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
