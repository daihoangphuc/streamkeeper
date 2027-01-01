import { Maximize, Minimize, Pause, PictureInPicture2, Play, Volume2, VolumeX } from "lucide-react";
import { memo, type RefObject } from "react";

import type { PlayerLabels } from "@/components/player/player-types";
import { formatPlayerTime } from "@/components/video-storyboard";
import { PLAYER_PLAYBACK_RATES } from "@/lib/player-prefs";
import { cn } from "@/lib/utils";

export const PlayerControls = memo(function PlayerControls({
  timeDisplayRef,
  mutedRef,
  isPlaying,
  duration,
  isMuted,
  volume,
  playbackRate,
  qualityLevels,
  qualityChoice,
  onApplyQualityLevel,
  pipSupported,
  isAudioOnly,
  isPip,
  isFullscreen,
  onTogglePlay,
  onApplyMuted,
  onApplyVolume,
  onApplyPlaybackRate,
  onTogglePip,
  onToggleFullscreen,
  onRevealControls,
  labels,
}: {
  timeDisplayRef: RefObject<HTMLSpanElement | null>;
  mutedRef: RefObject<boolean>;
  isPlaying: boolean;
  duration: number;
  isMuted: boolean;
  volume: number;
  playbackRate: number;
  qualityLevels: Array<{ bitrate: number; width: number; height: number }>;
  qualityChoice: number;
  onApplyQualityLevel: (choice: number) => void;
  pipSupported: boolean;
  isAudioOnly: boolean;
  isPip: boolean;
  isFullscreen: boolean;
  onTogglePlay: () => void;
  onApplyMuted: (muted: boolean) => void;
  onApplyVolume: (vol: number) => void;
  onApplyPlaybackRate: (rate: number) => void;
  onTogglePip: () => void;
  onToggleFullscreen: () => void;
  onRevealControls: () => void;
  labels: PlayerLabels;
}) {
  return (
    <div className="flex items-center gap-1 sm:gap-3">
      <button
        type="button"
        onClick={(event) => {
          if (event.detail > 0) event.currentTarget.blur();
          onTogglePlay();
        }}
        aria-label={isPlaying ? labels.pause : labels.play}
        title={isPlaying ? labels.pause : labels.play}
        className="touch-expand grid h-8 w-8 shrink-0 place-items-center rounded-full hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-9 sm:w-9"
      >
        {isPlaying ? (
          <Pause className="h-5 w-5 fill-current" aria-hidden="true" />
        ) : (
          <Play className="h-5 w-5 fill-current" aria-hidden="true" />
        )}
      </button>
      <span className="shrink-0 whitespace-nowrap font-mono text-[11px] tabular-nums sm:text-xs">
        <span ref={timeDisplayRef}>0:00</span> / {formatPlayerTime(duration)}
      </span>
      <div className="ml-auto flex items-center gap-0.5 sm:gap-2">
        <button
          type="button"
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            onApplyMuted(!mutedRef.current);
            onRevealControls();
          }}
          aria-label={isMuted ? labels.unmute : labels.mute}
          title={isMuted ? labels.unmute : labels.mute}
          className="touch-expand grid h-8 w-8 shrink-0 place-items-center rounded-full hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-9 sm:w-9"
        >
          {isMuted || volume === 0 ? (
            <VolumeX className="h-5 w-5" aria-hidden="true" />
          ) : (
            <Volume2 className="h-5 w-5" aria-hidden="true" />
          )}
        </button>
        <input
          aria-label={labels.volume}
          type="range"
          min="0"
          max="1"
          step="0.05"
          value={isMuted ? 0 : volume}
          onChange={(event) => {
            onApplyVolume(Number(event.currentTarget.value));
            onRevealControls();
          }}
          className="hidden h-1 w-16 cursor-pointer rounded accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:block"
        />
        <select
          aria-label={labels.speed}
          title={labels.speed}
          value={playbackRate}
          onChange={(event) => {
            onApplyPlaybackRate(Number(event.currentTarget.value));
            onRevealControls();
          }}
          className="h-7 shrink-0 rounded bg-white/15 px-1.5 font-mono text-[11px] tabular-nums text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-8 sm:text-xs"
        >
          {PLAYER_PLAYBACK_RATES.map((rate) => (
            <option key={rate} value={rate} className="bg-popover text-popover-foreground">
              {`${rate}×`}
            </option>
          ))}
        </select>
        {qualityLevels.length > 1 ? (
          <select
            aria-label={labels.quality}
            title={labels.quality}
            value={qualityChoice}
            onChange={(event) => {
              onApplyQualityLevel(Number(event.currentTarget.value));
              onRevealControls();
            }}
            className="h-7 shrink-0 rounded bg-white/15 px-1.5 font-mono text-[11px] tabular-nums text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-8 sm:text-xs"
          >
            <option value={-1} className="bg-popover text-popover-foreground">
              {labels.qualityAuto}
            </option>
            {qualityLevels.map((level, i) => (
              <option key={i} value={i} className="bg-popover text-popover-foreground">
                {level.height > 0
                  ? `${Math.min(level.width || level.height, level.height)}p`
                  : `${Math.round(level.bitrate / 1000)}k`}
              </option>
            ))}
          </select>
        ) : null}
        {pipSupported && !isAudioOnly ? (
          <button
            type="button"
            onClick={(event) => {
              if (event.detail > 0) event.currentTarget.blur();
              onTogglePip();
            }}
            aria-label={isPip ? labels.pipExit : labels.pipEnter}
            title={isPip ? labels.pipExit : labels.pipEnter}
            className={cn(
              "touch-expand hidden h-8 w-8 shrink-0 place-items-center rounded-full hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary min-[350px]:grid sm:h-9 sm:w-9",
              isPip && "text-primary",
            )}
          >
            <PictureInPicture2 className="h-4 w-4" aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            onToggleFullscreen();
          }}
          aria-label={isFullscreen ? labels.fullscreenExit : labels.fullscreenEnter}
          title={isFullscreen ? labels.fullscreenExit : labels.fullscreenEnter}
          className="touch-expand grid h-8 w-8 shrink-0 place-items-center rounded-full hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-9 sm:w-9"
        >
          {isFullscreen ? (
            <Minimize className="h-5 w-5" aria-hidden="true" />
          ) : (
            <Maximize className="h-5 w-5" aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );
});
