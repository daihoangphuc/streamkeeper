import { type RefObject, useEffect, useRef, useState } from "react";

import type { HoverPreview, PlayerLabels } from "@/components/player/player-types";
import { formatPlayerTime, storyCueForTime, type StoryData } from "@/components/video-storyboard";
import { type TimeRange, trackModeAtTime } from "@/lib/hls-track-mode";
import { clampTooltipPct } from "@/lib/player-prefs";
import { cn } from "@/lib/utils";

function StoryboardTooltip({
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
      className="pointer-events-none absolute bottom-6 z-10 w-28 -translate-x-1/2 overflow-hidden rounded-md border border-border bg-black shadow-xl"
      style={{ left: `${clampedLeftPct.toFixed(1)}%` }}
    >
      {canCrop && spriteCue && story?.sheet ? (
        <div
          role="img"
          aria-label=""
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
}

export function PlayerTimeline({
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
  effectivePlayedPct,
  audioOnlyRanges,
  isScrubbing,
  setIsScrubbing,
  setScrubPct,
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
  sendSeekHintRef: RefObject<(timeSec: number, immediate?: boolean) => void>;
  scheduleHoverSeekHintRef: RefObject<(timeSec: number) => void>;
  cancelHoverSeekHintRef: RefObject<() => void>;
  duration: number;
  bufferedPct: number;
  effectivePlayedPct: number;
  audioOnlyRanges: TimeRange[];
  isScrubbing: boolean;
  setIsScrubbing: (v: boolean) => void;
  setScrubPct: (v: number | null) => void;
  story: StoryData | null;
  posterUrl: string | null;
  seekBy: (deltaSec: number) => void;
  revealControls: () => void;
  labels: PlayerLabels;
}) {
  const [hoverPreview, setHoverPreview] = useState<HoverPreview | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const rectRef = useRef<DOMRect | null>(null);

  useEffect(() => {
    const invalidateRect = () => {
      rectRef.current = null;
    };
    window.addEventListener("resize", invalidateRect, { passive: true });
    return () => window.removeEventListener("resize", invalidateRect);
  }, []);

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
      aria-valuetext={`${Math.round(effectivePlayedPct)}% / ${Math.round(bufferedPct)}%`}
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
        if (!isScrubbing) setHoverPreview(null);
      }}
      onPointerDown={(e) => {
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
        setScrubPct(ratio * 100);
        if (timeDisplayRef.current) {
          timeDisplayRef.current.textContent = formatPlayerTime(Math.floor(target));
        }
        setHoverPreview({ time: target, xPct: ratio * 100 });
        sendSeekHintRef.current(target, false);
        revealControls();
      }}
      onPointerMove={(e) => {
        const video = videoRef.current;
        if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
        const ratio = getTrackRatio(e.clientX, e.currentTarget);
        const target = ratio * video.duration;
        setHoverPreview({ time: target, xPct: ratio * 100 });
        if (!isScrubbing && e.buttons === 0) {
          if (e.pointerType === "mouse") {
            scheduleHoverSeekHintRef.current(target);
          }
          return;
        }
        cancelHoverSeekHintRef.current();
        pendingSeekRef.current = target;
        isScrubbingRef.current = true;
        setIsScrubbing(true);
        setScrubPct(ratio * 100);
        if (timeDisplayRef.current) {
          timeDisplayRef.current.textContent = formatPlayerTime(Math.floor(target));
        }
        sendSeekHintRef.current(target, false);
        revealControls();
      }}
      onPointerUp={(e) => {
        const video = videoRef.current;
        const ratio = getTrackRatio(e.clientX, e.currentTarget);
        isScrubbingRef.current = false;
        if (video && Number.isFinite(video.duration) && video.duration > 0) {
          const target = pendingSeekRef.current ?? ratio * video.duration;
          seekToSecondsRef.current(target);
        }
        pendingSeekRef.current = null;
        setIsScrubbing(false);
        setScrubPct(null);
        if (e.pointerType !== "mouse") {
          setHoverPreview(null);
        }
        revealControls();
      }}
      onPointerCancel={(e) => {
        rectRef.current = null;
        cancelHoverSeekHintRef.current();
        isScrubbingRef.current = false;
        pendingSeekRef.current = null;
        setIsScrubbing(false);
        setScrubPct(null);
        if (timeDisplayRef.current) {
          timeDisplayRef.current.textContent = formatPlayerTime(currentTimeRef.current);
        }
        if (e.pointerType !== "mouse") {
          setHoverPreview(null);
        }
      }}
    >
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
                  title={labels.audioOnlyTitle}
                  className="pointer-events-none absolute inset-y-0 rounded-full bg-record/60"
                  style={{
                    left: `${leftPct.toFixed(2)}%`,
                    width: `${widthPct.toFixed(2)}%`,
                  }}
                />
              );
            })
          : null}
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-white/35"
          style={{ width: `${bufferedPct.toFixed(1)}%` }}
        />
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-primary"
          style={{ width: `${effectivePlayedPct.toFixed(2)}%` }}
        />
        <div
          className={cn(
            "pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary shadow ring-2 ring-white/90 transition-transform duration-150 sm:h-3 sm:w-3",
            isScrubbing
              ? "scale-125 opacity-100"
              : "scale-75 opacity-0 group-hover/scrub:scale-100 group-hover/scrub:opacity-100",
          )}
          style={{ left: `${effectivePlayedPct.toFixed(2)}%` }}
        />
      </div>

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
}
