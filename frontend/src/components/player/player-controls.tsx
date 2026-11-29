import { Maximize, Minimize, Pause, PictureInPicture2, Play, Volume2, VolumeX } from "lucide-react";
import type { RefObject } from "react";

import type { PlayerLabels } from "@/components/player/player-types";
import { formatPlayerTime } from "@/components/video-storyboard";
import { PLAYER_PLAYBACK_RATES } from "@/lib/player-prefs";
import { cn } from "@/lib/utils";

export function PlayerControls({
  timeDisplayRef,
  mutedRef,
  isPlaying,
  duration,
  isMuted,
  volume,
  playbackRate,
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
    <div className="flex items-center gap-1.5 sm:gap-3">
      <button
        type="button"
        onClick={(event) => {
          event.currentTarget.blur();
          onTogglePlay();
        }}
        aria-label={isPlaying ? labels.pause : labels.play}
        className="touch-44 grid h-9 w-9 place-items-center rounded-full hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-auto sm:w-auto sm:p-1.5"
      >
        {isPlaying ? (
          <Pause className="h-5 w-5 fill-current" aria-hidden="true" />
        ) : (
          <Play className="h-5 w-5 fill-current" aria-hidden="true" />
        )}
      </button>
      <span className="min-w-[5.25rem] font-mono text-xs tabular-nums">
        <span ref={timeDisplayRef}>0:00</span> / {formatPlayerTime(duration)}
      </span>
      <div className="ml-auto flex items-center gap-1 sm:gap-2">
        <button
          type="button"
          onClick={(event) => {
            event.currentTarget.blur();
            onApplyMuted(!mutedRef.current);
            onRevealControls();
          }}
          aria-label={isMuted ? labels.unmute : labels.mute}
          className="touch-44 grid h-9 w-9 place-items-center rounded-full hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-auto sm:w-auto sm:p-1.5"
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
          className="hidden h-1 w-16 cursor-pointer accent-primary sm:block"
        />
        <select
          aria-label={labels.speed}
          value={playbackRate}
          onChange={(event) => {
            onApplyPlaybackRate(Number(event.currentTarget.value));
            event.currentTarget.blur();
            onRevealControls();
          }}
          className="h-9 rounded bg-black/70 px-1.5 text-xs text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-8"
        >
          {PLAYER_PLAYBACK_RATES.map((rate) => (
            <option key={rate} value={rate} className="bg-black text-white">
              {rate === 1 ? labels.speedDefault : `${rate}×`}
            </option>
          ))}
        </select>
        {pipSupported && !isAudioOnly ? (
          <button
            type="button"
            onClick={(event) => {
              event.currentTarget.blur();
              onTogglePip();
            }}
            aria-label={isPip ? labels.pipExit : labels.pipEnter}
            title={isPip ? labels.pipExit : labels.pipEnter}
            className={cn(
              "touch-44 grid h-9 w-9 place-items-center rounded-full hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-auto sm:w-auto sm:p-1.5",
              isPip && "text-primary",
            )}
          >
            <PictureInPicture2 className="h-4 w-4" aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          onClick={(event) => {
            event.currentTarget.blur();
            onToggleFullscreen();
          }}
          aria-label={isFullscreen ? labels.fullscreenExit : labels.fullscreenEnter}
          className="touch-44 grid h-9 w-9 place-items-center rounded-full hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-auto sm:w-auto sm:p-1.5"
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
}
