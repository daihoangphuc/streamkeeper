import { memo, type RefObject, useCallback, useEffect, useRef, useState } from "react";

import type { HoverPreview, PlayerLabels } from "@/components/player/player-types";
import { formatPlayerTime, storyCueForTime, type StoryData } from "@/components/video-storyboard";
import { type TimeRange, trackModeAtTime } from "@/lib/hls-track-mode";
import { clampTooltipPct } from "@/lib/player-prefs";
import { cn } from "@/lib/utils";

export const PlayerTimeline = memo(function PlayerTimeline({
  videoRef,
  timeDisplayRef,
  currentTimeRef,
  pendingSeekRef,
  isScrubbingRef,
  seekToSecondsRef,
  sendSeekHintRef,
  scheduleHoverSeekHintRef,
  cancelHoverSeekHintRef,
  duration,
  bufferedPct,
  bufferedRanges,
  effectivePlayedPct,
  isPlaying,
  controlsShown,
  audioOnlyRanges,
  isScrubbing,
  setIsScrubbing,
  story,
  posterUrl,
  seekBy,
  revealControls,
  labels,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  timeDisplayRef: RefObject<HTMLSpanElement | null>;
  currentTimeRef: RefObject<number>;
  pendingSeekRef: RefObject<number | null>;
  isScrubbingRef: RefObject<boolean>;
  seekToSecondsRef: RefObject<(targetSec: number) => void>;
  sendSeekHintRef: RefObject<(timeSec: number, immediate?: boolean, committed?: boolean) => void>;
  scheduleHoverSeekHintRef: RefObject<(timeSec: number) => void>;
  cancelHoverSeekHintRef: RefObject<() => void>;
  duration: number;
  bufferedPct: number;
  bufferedRanges: Array<{ start: number; end: number }>;
  effectivePlayedPct: number;
  isPlaying: boolean;
  controlsShown: boolean;
  audioOnlyRanges: TimeRange[];
  isScrubbing: boolean;
  setIsScrubbing: (v: boolean) => void;
  story: StoryData | null;
  posterUrl: string | null;
  seekBy: (deltaSec: number) => void;
  revealControls: () => void;
  labels: PlayerLabels;
}) {
  const [hoverPreview, setHoverPreview] = useState<HoverPreview | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const playedBarRef = useRef<HTMLDivElement | null>(null);
  const thumbWrapRef = useRef<HTMLDivElement | null>(null);
  const rectRef = useRef<DOMRect | null>(null);
  const hoverRafRef = useRef<number | null>(null);
  const pendingHoverRef = useRef<HoverPreview | null>(null);
  // Finding 14d + A-P5: sprite sheets already warmed (first sheet eagerly
  // at low priority, the rest lazily on hover/scrub — see below).
  const warmedSheetUrlsRef = useRef<Set<string>>(new Set());
  const storyRef = useRef<StoryData | null>(story);
  const warmStoryboardSheet = useCallback((url: string) => {
    if (!url || warmedSheetUrlsRef.current.has(url)) return;
    warmedSheetUrlsRef.current.add(url);
    const img = new Image();
    img.decoding = "async";
    // Intersection cast: fetchPriority is missing from older DOM libs and
    // silently ignored by browsers without fetch-priority support.
    (img as HTMLImageElement & { fetchPriority?: string }).fetchPriority = "low";
    img.src = url;
  }, []);

  const paintPlayheadRatio = useCallback((rawRatio: number) => {
    const ratio = Number.isFinite(rawRatio) ? Math.min(1, Math.max(0, rawRatio)) : 0;
    if (playedBarRef.current) {
      playedBarRef.current.style.transform = `scaleX(${ratio.toFixed(5)})`;
    }
    if (thumbWrapRef.current) {
      thumbWrapRef.current.style.transform = `translate3d(${(ratio * 100).toFixed(3)}%, 0, 0)`;
    }
  }, []);

  const scheduleHoverPreview = useCallback(
    (next: HoverPreview | null) => {
      pendingHoverRef.current = next;
      if (next !== null) {
        // A-P5: lazily warm the sprite sheet covering the hovered/scrubbed
        // time (low priority) just before the tooltip paints it.
        const currentStory = storyRef.current;
        if (currentStory?.isSprite) {
          const cue = storyCueForTime(currentStory.cues, next.time);
          if (cue?.baseUrl) warmStoryboardSheet(cue.baseUrl);
        }
      }
      if (next === null) {
        if (hoverRafRef.current !== null) {
          window.cancelAnimationFrame(hoverRafRef.current);
          hoverRafRef.current = null;
        }
        setHoverPreview(null);
        return;
      }
      if (hoverRafRef.current !== null) return;
      hoverRafRef.current = window.requestAnimationFrame(() => {
        hoverRafRef.current = null;
        setHoverPreview(pendingHoverRef.current);
      });
    },
    [warmStoryboardSheet],
  );

  useEffect(() => {
    const invalidateRect = () => {
      rectRef.current = null;
    };
    window.addEventListener("resize", invalidateRect, { passive: true });
    return () => {
      window.removeEventListener("resize", invalidateRect);
      if (hoverRafRef.current !== null) {
        window.cancelAnimationFrame(hoverRafRef.current);
        hoverRafRef.current = null;
      }
    };
  }, []);

  // Preload ONLY the first storyboard sprite sheet once story data is
  // available so the first hover preview renders instantly without competing
  // with the manifest/first segment. Remaining sheets load lazily when
  // hover/scrub approaches their time range (see scheduleHoverPreview).
  // No-op when storyboard is disabled (story null).
  useEffect(() => {
    storyRef.current = story;
    warmedSheetUrlsRef.current = new Set();
    if (!story?.isSprite) return;
    const firstSheet = story.cues.find((cue) => cue.x !== null && cue.baseUrl)?.baseUrl;
    if (firstSheet) warmStoryboardSheet(firstSheet);
  }, [story, warmStoryboardSheet]);

  // Sync playhead position from React state when paused/seeking/idle; when
  // actively playing with controls shown, the 60 FPS rAF loop owns the transform.
  useEffect(() => {
    if (!isScrubbingRef.current && !(isPlaying && controlsShown && duration > 0)) {
      paintPlayheadRatio(effectivePlayedPct / 100);
    }
  }, [controlsShown, duration, effectivePlayedPct, isPlaying, isScrubbingRef, paintPlayheadRatio]);

  // 60 FPS GPU-composited playhead animation while playing with controls visible (0 React re-renders).
  useEffect(() => {
    if (!isPlaying || !controlsShown || isScrubbing || duration <= 0) return;
    let rafId = 0;
    const tick = () => {
      const video = videoRef.current;
      if (
        video &&
        !isScrubbingRef.current &&
        Number.isFinite(video.duration) &&
        video.duration > 0
      ) {
        paintPlayheadRatio(video.currentTime / video.duration);
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    controlsShown,
    duration,
    isPlaying,
    isScrubbing,
    isScrubbingRef,
    paintPlayheadRatio,
    videoRef,
  ]);

  const getTrackRatio = (clientX: number, el: HTMLDivElement): number => {
    let rect = rectRef.current;
    if (!rect || rect.width <= 0) {
      rect = el.getBoundingClientRect();
      rectRef.current = rect;
    }
    if (rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };

  return (
    <div
      ref={trackRef}
      className="group/scrub relative flex h-6 w-full touch-none cursor-pointer items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-5"
      role="slider"
      tabIndex={0}
      aria-label={labels.timelineAria}
      aria-valuenow={Math.round(effectivePlayedPct)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={`${formatPlayerTime((effectivePlayedPct / 100) * duration)} / ${formatPlayerTime(duration)}`}
      onKeyDown={(e) => {
        const video = videoRef.current;
        if (!video) return;
        const dur = video.duration;
        if (!dur || !Number.isFinite(dur) || dur <= 0) return;
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          e.stopPropagation();
          seekBy(-5);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          e.stopPropagation();
          seekBy(5);
        } else if (e.key === "Home") {
          e.preventDefault();
          e.stopPropagation();
          seekToSecondsRef.current(0);
          revealControls();
        } else if (e.key === "End") {
          e.preventDefault();
          e.stopPropagation();
          seekToSecondsRef.current(dur);
          revealControls();
        }
      }}
      onPointerEnter={(e) => {
        rectRef.current = e.currentTarget.getBoundingClientRect();
      }}
      onPointerLeave={() => {
        rectRef.current = null;
        cancelHoverSeekHintRef.current();
        if (!isScrubbing) scheduleHoverPreview(null);
      }}
      onPointerDown={(e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        const video = videoRef.current;
        if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        rectRef.current = e.currentTarget.getBoundingClientRect();
        const ratio = getTrackRatio(e.clientX, e.currentTarget);
        const target = ratio * video.duration;
        cancelHoverSeekHintRef.current();
        pendingSeekRef.current = target;
        isScrubbingRef.current = true;
        setIsScrubbing(true);
        paintPlayheadRatio(ratio);
        if (timeDisplayRef.current) {
          timeDisplayRef.current.textContent = formatPlayerTime(Math.floor(target));
        }
        scheduleHoverPreview({ time: target, xPct: ratio * 100 });
        sendSeekHintRef.current(target, true);
        revealControls();
      }}
      onPointerMove={(e) => {
        const video = videoRef.current;
        if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
        const ratio = getTrackRatio(e.clientX, e.currentTarget);
        const target = ratio * video.duration;
        scheduleHoverPreview({ time: target, xPct: ratio * 100 });
        if (!isScrubbingRef.current && e.buttons === 0) {
          if (e.pointerType === "mouse") {
            scheduleHoverSeekHintRef.current(target);
          }
          return;
        }
        cancelHoverSeekHintRef.current();
        pendingSeekRef.current = target;
        if (!isScrubbingRef.current) {
          isScrubbingRef.current = true;
          setIsScrubbing(true);
        }
        paintPlayheadRatio(ratio);
        if (timeDisplayRef.current) {
          timeDisplayRef.current.textContent = formatPlayerTime(Math.floor(target));
        }
        sendSeekHintRef.current(target, false);
        revealControls();
      }}
      onPointerUp={(e) => {
        const video = videoRef.current;
        const ratio = getTrackRatio(e.clientX, e.currentTarget);
        const wasScrubbing = isScrubbingRef.current || pendingSeekRef.current !== null;
        isScrubbingRef.current = false;
        if (wasScrubbing && video && Number.isFinite(video.duration) && video.duration > 0) {
          const target = pendingSeekRef.current ?? ratio * video.duration;
          paintPlayheadRatio(target / video.duration);
          seekToSecondsRef.current(target);
        }
        pendingSeekRef.current = null;
        setIsScrubbing(false);
        if (e.pointerType !== "mouse") {
          scheduleHoverPreview(null);
        }
        revealControls();
      }}
      onPointerCancel={(e) => {
        rectRef.current = null;
        cancelHoverSeekHintRef.current();
        isScrubbingRef.current = false;
        pendingSeekRef.current = null;
        setIsScrubbing(false);
        paintPlayheadRatio(effectivePlayedPct / 100);
        if (timeDisplayRef.current) {
          timeDisplayRef.current.textContent = formatPlayerTime(currentTimeRef.current);
        }
        if (e.pointerType !== "mouse") {
          scheduleHoverPreview(null);
        }
      }}
    >
      <TimelineTrack
        duration={duration}
        bufferedPct={bufferedPct}
        bufferedRanges={bufferedRanges}
        audioOnlyRanges={audioOnlyRanges}
        isScrubbing={isScrubbing}
        audioOnlyTitle={labels.audioOnlyTitle}
        playedBarRef={playedBarRef}
        thumbWrapRef={thumbWrapRef}
      />

      {hoverPreview ? (
        <StoryboardTooltip
          hoverPreview={hoverPreview}
          story={story}
          posterUrl={posterUrl}
          audioOnlyRanges={audioOnlyRanges}
          audioOnlyBadge={labels.audioOnlyBadge}
        />
      ) : null}
    </div>
  );
});

/**
 * Memoized timeline bar layers so 60 FPS hover-preview updates only re-render
 * StoryboardTooltip and never re-diff buffered/audio ranges or reset the
 * GPU-composited playhead transform owned by the rAF loop.
 */
const TimelineTrack = memo(function TimelineTrack({
  duration,
  bufferedPct,
  bufferedRanges,
  audioOnlyRanges,
  isScrubbing,
  audioOnlyTitle,
  playedBarRef,
  thumbWrapRef,
}: {
  duration: number;
  bufferedPct: number;
  bufferedRanges: Array<{ start: number; end: number }>;
  audioOnlyRanges: TimeRange[];
  isScrubbing: boolean;
  audioOnlyTitle: string;
  playedBarRef: RefObject<HTMLDivElement | null>;
  thumbWrapRef: RefObject<HTMLDivElement | null>;
}) {
  return (
    <div
      className={cn(
        "relative w-full rounded-full bg-white/25 transition-[height] duration-150",
        isScrubbing ? "h-1.5" : "h-1 group-hover/scrub:h-1.5",
      )}
    >
      {duration > 0 && audioOnlyRanges.length > 0
        ? audioOnlyRanges.map((range) => {
            const leftPct = Math.max(0, Math.min(100, (range.start / duration) * 100));
            const rightPct = Math.max(leftPct, Math.min(100, (range.end / duration) * 100));
            const widthPct = rightPct - leftPct;
            if (widthPct <= 0) return null;
            return (
              <div
                key={`${range.start}-${range.end}`}
                title={audioOnlyTitle}
                className="pointer-events-none absolute inset-y-0 rounded-full bg-record/60"
                style={{
                  left: `${leftPct.toFixed(2)}%`,
                  width: `${widthPct.toFixed(2)}%`,
                }}
              />
            );
          })
        : null}
      {duration > 0 && bufferedRanges.length > 0 ? (
        bufferedRanges.map((range, idx) => {
          const startPct = Math.max(0, Math.min(100, (range.start / duration) * 100));
          const widthRatio = Math.max(0, Math.min(1, (range.end - range.start) / duration));
          if (widthRatio <= 0.0005) return null;
          return (
            <div
              key={`${idx}-${Math.round(range.start)}`}
              className="pointer-events-none absolute inset-0 origin-left rounded-full bg-white/35"
              style={{
                transform: `translate3d(${startPct.toFixed(2)}%, 0, 0) scaleX(${widthRatio.toFixed(4)})`,
              }}
            />
          );
        })
      ) : bufferedPct > 0 ? (
        <div
          className="pointer-events-none absolute inset-0 origin-left rounded-full bg-white/35"
          style={{ transform: `scaleX(${(bufferedPct / 100).toFixed(4)})` }}
        />
      ) : null}
      <div
        ref={playedBarRef}
        className="pointer-events-none absolute inset-0 origin-left rounded-full bg-primary-fill"
      />
      <div ref={thumbWrapRef} className="pointer-events-none absolute inset-0">
        <div
          className={cn(
            "absolute left-0 top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary-fill shadow ring-2 ring-white/90 transition-transform duration-150 sm:h-3 sm:w-3",
            isScrubbing
              ? "scale-125 opacity-100"
              : "scale-75 opacity-0 group-hover/scrub:scale-100 group-hover/scrub:opacity-100",
          )}
        />
      </div>
    </div>
  );
});

const StoryboardTooltip = memo(function StoryboardTooltip({
  hoverPreview,
  story,
  posterUrl,
  audioOnlyRanges,
  audioOnlyBadge,
}: {
  hoverPreview: HoverPreview;
  story: StoryData | null;
  posterUrl: string | null;
  audioOnlyRanges: TimeRange[];
  audioOnlyBadge: string;
}) {
  const hoverCue = story ? storyCueForTime(story.cues, hoverPreview.time) : null;
  const hoverImg = hoverCue?.baseUrl || posterUrl || null;
  const spriteCue = hoverCue && hoverCue.x !== null && hoverCue.y !== null ? hoverCue : null;
  const canCrop = spriteCue && story?.sheet && spriteCue.w > 0 && spriteCue.h > 0;
  const scale = canCrop ? 112 / (spriteCue?.w ?? 160) : 1;
  const clampedLeftPct = clampTooltipPct(hoverPreview.xPct);
  const hoverIsAudio =
    audioOnlyRanges.length > 0 && trackModeAtTime(audioOnlyRanges, hoverPreview.time) === "audio";

  return (
    <div
      className="pointer-events-none absolute bottom-6 z-10 w-28 -translate-x-1/2 overflow-hidden rounded-md border border-white/15 bg-black shadow-xl"
      style={{ left: `${clampedLeftPct.toFixed(1)}%` }}
    >
      {canCrop && spriteCue && story?.sheet ? (
        <div
          aria-hidden="true"
          style={{
            width: 112,
            height: spriteCue.h * scale,
            backgroundImage: `url("${encodeURI(spriteCue.baseUrl).replace(/"/g, "%22")}")`,
            backgroundSize: `${story.sheet.width * scale}px ${story.sheet.height * scale}px`,
            backgroundPosition: `-${(spriteCue.x ?? 0) * scale}px -${(spriteCue.y ?? 0) * scale}px`,
            backgroundRepeat: "no-repeat",
          }}
        />
      ) : hoverImg ? (
        <img
          src={hoverImg}
          alt=""
          width={112}
          height={63}
          loading="lazy"
          fetchPriority="low"
          decoding="async"
          className="aspect-video w-full object-cover"
        />
      ) : null}
      {hoverIsAudio ? (
        <div className="bg-record px-1.5 py-0.5 text-center text-[9px] font-semibold text-record-foreground">
          {audioOnlyBadge}
        </div>
      ) : null}
      <div className="bg-black/85 px-1.5 py-0.5 text-center font-mono text-[10px] tabular-nums text-white">
        {formatPlayerTime(hoverPreview.time)}
      </div>
    </div>
  );
});
