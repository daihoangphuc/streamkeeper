import { Link } from "@tanstack/react-router";
import { ExternalLink, SkipForward, Sparkles, Volume2, VolumeX } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

import { AdSlot } from "@/components/ads/ad-slot";
import type { ActivePlayerAdBreak } from "@/components/player/use-player-ad-break";
import { formatPlayerTime } from "@/components/video-storyboard";
import { useT } from "@/lib/i18n";
import { fireVastBeacons, type VastCreative } from "@/lib/player-ads";

const VAST_START_TIMEOUT_MS = 4_500;

function VastVideoBreak({
  creative,
  configuredSkipSeconds,
  initialMuted,
  initialVolume,
  billingVisible,
  onComplete,
  onErrorFallback,
}: {
  creative: VastCreative;
  configuredSkipSeconds: number;
  initialMuted: boolean;
  initialVolume: number;
  billingVisible: boolean;
  onComplete: () => void;
  onErrorFallback: () => void;
}) {
  const tr = useT();
  const adVideoRef = useRef<HTMLVideoElement | null>(null);
  const firedRef = useRef<Set<string>>(new Set());
  const startedRef = useRef(false);
  const [muted, setMuted] = useState(initialMuted);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [adDuration, setAdDuration] = useState<number>(creative.durationSeconds ?? 0);

  const effectiveSkipSec =
    creative.skipOffsetSeconds !== null
      ? Math.max(3, Math.min(configuredSkipSeconds, creative.skipOffsetSeconds))
      : configuredSkipSeconds;

  const fireOnce = (key: string, urls: readonly string[]) => {
    if (firedRef.current.has(key)) return;
    firedRef.current.add(key);
    fireVastBeacons(urls);
  };

  useEffect(() => {
    fireOnce("impression", creative.impressions);
    const video = adVideoRef.current;
    if (!video) return;
    video.volume = Math.min(1, Math.max(0, initialVolume));
    video.muted = initialMuted;

    // Try unmuted play first (works on user Play click); fall back to muted play on mid-roll.
    void video.play().catch(() => {
      if (!adVideoRef.current) return;
      adVideoRef.current.muted = true;
      setMuted(true);
      void adVideoRef.current.play().catch(() => {
        onErrorFallback();
      });
    });

    const startTimeout = window.setTimeout(() => {
      if (!startedRef.current) {
        onErrorFallback();
      }
    }, VAST_START_TIMEOUT_MS);

    return () => {
      window.clearTimeout(startTimeout);
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creative.mediaUrl]);

  const remainingTotal = adDuration > 0 ? Math.max(0, Math.ceil(adDuration - elapsedSec)) : null;
  const skipCountdown = Math.max(0, Math.ceil(effectiveSkipSec - elapsedSec));
  const canSkip = skipCountdown <= 0;
  const progressRatio = adDuration > 0 ? Math.min(1, Math.max(0, elapsedSec / adDuration)) : 0;

  const handleToggleMute = () => {
    const video = adVideoRef.current;
    if (!video) return;
    const nextMuted = !muted;
    video.muted = nextMuted;
    setMuted(nextMuted);
    fireVastBeacons(nextMuted ? creative.tracking.mute : creative.tracking.unmute);
  };

  const handleSkip = () => {
    if (!canSkip) return;
    fireOnce("skip", creative.tracking.skip);
    onComplete();
  };

  return (
    <div
      role="region"
      aria-label={tr("ads.playerAdRegionAria")}
      className="absolute inset-0 z-35 flex flex-col justify-between bg-brand-obsidian text-white"
    >
      <video
        ref={adVideoRef}
        src={creative.mediaUrl}
        playsInline
        preload="auto"
        onPlaying={() => {
          startedRef.current = true;
          fireOnce("start", creative.tracking.start);
        }}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setAdDuration(d);
        }}
        onTimeUpdate={(e) => {
          const v = e.currentTarget;
          const ct = v.currentTime;
          const d = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : adDuration;
          if (Number.isFinite(ct)) setElapsedSec(ct);
          if (d > 0) {
            const pct = ct / d;
            if (pct >= 0.25) fireOnce("firstQuartile", creative.tracking.firstQuartile);
            if (pct >= 0.5) fireOnce("midpoint", creative.tracking.midpoint);
            if (pct >= 0.75) fireOnce("thirdQuartile", creative.tracking.thirdQuartile);
          }
        }}
        onEnded={() => {
          fireOnce("complete", creative.tracking.complete);
          onComplete();
        }}
        onError={onErrorFallback}
        className="h-full w-full bg-brand-obsidian object-contain"
      />

      {/* Top HUD: Ad badge + advertiser CTA + Mute & Ad-free link */}
      <div className="pointer-events-none absolute inset-x-0 top-0 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-b from-black/80 via-black/35 to-transparent px-3 pb-6 pt-2.5 sm:px-4 sm:pt-3">
        <div className="pointer-events-auto flex min-w-0 items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded bg-warn px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums text-brand-obsidian">
            {tr("ads.playerAdBadge")}
            {remainingTotal !== null ? ` · ${formatPlayerTime(remainingTotal)}` : ""}
          </span>
          {creative.adTitle ? (
            <span className="hidden max-w-[200px] truncate text-xs font-medium text-white/90 sm:inline">
              {creative.adTitle}
            </span>
          ) : null}
          {creative.clickThroughUrl ? (
            <a
              href={creative.clickThroughUrl}
              target="_blank"
              rel="noopener noreferrer sponsored"
              onClick={() => fireVastBeacons(creative.tracking.click)}
              className="inline-flex items-center gap-1 rounded-full bg-black/65 px-2.5 py-1 text-[11px] font-medium text-white ring-1 ring-white/20 transition-colors hover:bg-black/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <span>{tr("ads.playerVisitSponsor")}</span>
              <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
            </a>
          ) : null}
        </div>

        <div className="pointer-events-auto flex items-center gap-2">
          {billingVisible ? (
            <Link
              to="/pricing"
              className="hidden items-center gap-1 rounded-full bg-black/65 px-2.5 py-1 text-[11px] font-medium text-white/90 ring-1 ring-white/20 transition-colors hover:bg-black/85 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:inline-flex"
            >
              <Sparkles className="h-3 w-3 text-warn" aria-hidden="true" />
              <span>{tr("ads.playerWatchAdFree")}</span>
            </Link>
          ) : null}
          <button
            type="button"
            onClick={handleToggleMute}
            aria-label={muted ? tr("player.unmute") : tr("player.mute")}
            className="touch-expand grid h-8 w-8 place-items-center rounded-full bg-black/65 text-white ring-1 ring-white/20 transition-colors hover:bg-black/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            {muted ? (
              <VolumeX className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Volume2 className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {/* Bottom HUD: YouTube-style Skip pill + golden progress bar */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-2 bg-gradient-to-t from-black/85 via-black/40 to-transparent pt-8">
        <div className="flex items-center justify-end px-3 pb-1 sm:px-4">
          <button
            type="button"
            disabled={!canSkip}
            onClick={handleSkip}
            aria-live="polite"
            className="pointer-events-auto inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/25 bg-black/80 px-3.5 py-1.5 font-mono text-xs font-semibold tabular-nums text-white shadow-lg backdrop-blur-xs transition-colors hover:bg-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-default disabled:opacity-85"
          >
            {canSkip ? (
              <>
                <span>{tr("ads.playerSkipAd")}</span>
                <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
              </>
            ) : (
              <span>{tr("ads.playerSkipIn", { seconds: skipCountdown })}</span>
            )}
          </button>
        </div>
        <div className="h-1 w-full bg-white/20">
          <div
            className="h-full origin-left bg-warn transition-transform duration-150"
            style={{ transform: `scaleX(${progressRatio.toFixed(4)})` }}
          />
        </div>
      </div>
    </div>
  );
}

function OverlayAdBreak({
  skipSeconds,
  billingVisible,
  onComplete,
}: {
  skipSeconds: number;
  billingVisible: boolean;
  onComplete: () => void;
}) {
  const tr = useT();
  const totalMs = Math.max(3, skipSeconds) * 1000;
  const [elapsedMs, setElapsedMs] = useState(0);
  const completedRef = useRef(false);

  useEffect(() => {
    const stepMs = 100;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      setElapsedMs((prev) => {
        const next = Math.min(totalMs, prev + stepMs);
        if (next >= totalMs && !completedRef.current) {
          completedRef.current = true;
          window.setTimeout(() => onComplete(), 180);
        }
        return next;
      });
    }, stepMs);
    return () => window.clearInterval(timer);
  }, [onComplete, totalMs]);

  const secondsLeft = Math.max(0, Math.ceil((totalMs - elapsedMs) / 1000));
  const progressRatio = Math.min(1, Math.max(0, elapsedMs / totalMs));

  return (
    <div
      role="region"
      aria-label={tr("ads.playerAdRegionAria")}
      className="absolute inset-0 z-35 flex flex-col justify-between bg-brand-obsidian/94 text-white backdrop-blur-xs"
    >
      {/* Top HUD */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-2.5 sm:px-4 sm:pt-3">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center rounded bg-warn px-1.5 py-0.5 font-mono text-[10px] font-bold text-brand-obsidian">
            {tr("ads.playerAdBadge")}
          </span>
          <span className="text-[11px] text-white/80">{tr("ads.keepsServiceFree")}</span>
        </div>
        {billingVisible ? (
          <Link
            to="/pricing"
            className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white/90 ring-1 ring-white/20 transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <Sparkles className="h-3 w-3 text-warn" aria-hidden="true" />
            <span>{tr("ads.playerWatchAdFree")}</span>
          </Link>
        ) : null}
      </div>

      {/* Centered SafeFrame 300x250 creative */}
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden px-3 py-1">
        <AdSlot
          placement="player_instream"
          eager
          className="max-w-full border-white/15 bg-black/50 px-2.5 py-2"
        />
      </div>

      {/* Bottom HUD: countdown + Skip/Continue + golden progress bar */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-end px-3 pb-1 sm:px-4">
          <button
            type="button"
            disabled={secondsLeft > 0}
            onClick={() => {
              if (!completedRef.current) {
                completedRef.current = true;
                onComplete();
              }
            }}
            aria-live="polite"
            className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/25 bg-black/80 px-3.5 py-1.5 font-mono text-xs font-semibold tabular-nums text-white shadow-lg transition-colors hover:bg-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-default disabled:opacity-85"
          >
            {secondsLeft > 0 ? (
              <span>{tr("ads.playerResumesIn", { seconds: secondsLeft })}</span>
            ) : (
              <>
                <span>{tr("ads.playerSkipAd")}</span>
                <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
              </>
            )}
          </button>
        </div>
        <div className="h-1 w-full bg-white/20">
          <div
            className="h-full origin-left bg-warn transition-transform duration-100"
            style={{ transform: `scaleX(${progressRatio.toFixed(4)})` }}
          />
        </div>
      </div>
    </div>
  );
}

export const PlayerAdOverlay = memo(function PlayerAdOverlay({
  activeBreak,
  initialMuted,
  initialVolume,
  billingVisible = false,
  onComplete,
  onVastErrorFallback,
}: {
  activeBreak: ActivePlayerAdBreak;
  initialMuted: boolean;
  initialVolume: number;
  billingVisible?: boolean;
  onComplete: () => void;
  onVastErrorFallback: () => void;
}) {
  const tr = useT();

  if (activeBreak.kind === "loading") {
    return (
      <div
        role="status"
        aria-label={tr("ads.playerLoadingAd")}
        className="absolute inset-0 z-35 grid place-items-center bg-brand-obsidian/90 text-white"
      >
        <div className="flex items-center gap-2 rounded-full bg-black/70 px-4 py-2 font-mono text-xs text-white/85 ring-1 ring-white/15">
          <span
            aria-hidden="true"
            className="sk-spinner inline-block h-4 w-4 rounded-full border-2 border-white/25 border-t-warn"
          />
          <span>{tr("ads.playerLoadingAd")}</span>
        </div>
      </div>
    );
  }

  if (activeBreak.kind === "vast") {
    return (
      <VastVideoBreak
        creative={activeBreak.creative}
        configuredSkipSeconds={activeBreak.skipSeconds}
        initialMuted={initialMuted}
        initialVolume={initialVolume}
        billingVisible={billingVisible}
        onComplete={onComplete}
        onErrorFallback={onVastErrorFallback}
      />
    );
  }

  return (
    <OverlayAdBreak
      skipSeconds={activeBreak.skipSeconds}
      billingVisible={billingVisible}
      onComplete={onComplete}
    />
  );
});
