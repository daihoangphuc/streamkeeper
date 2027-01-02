import { type I18nKey } from "@/lib/i18n";

export type PlaybackSource = { url: string; format: string; qoe_sample_rate?: number };

export type HoverPreview = { time: number; xPct: number };

export type RecordingPlayerProps = {
  recordingId: string;
  poster?: string | null;
  initialSource?: { url: string; format?: string; qoe_sample_rate?: number } | null;
  initialSourcePending?: boolean;
  /** URL WebVTT storyboard (/recordings/{id}/storyboard.vtt). Co thi hover timeline hien preview. */
  storyboardUrl?: string | null;
  title?: string;
  artist?: string;
  isAdmin?: boolean;
  /** True for Admin or paid tiers (Pro/Studio/Unlimited) who never see in-stream ads. */
  adFree?: boolean;
  /** Whether billing / pricing page is visible (controls "Watch ad-free" CTA inside ad HUD). */
  billingVisible?: boolean;
  onDurationResolved?: (durationSeconds: number) => void;
  className?: string;
};

export function getPlayerLabels(tr: (key: I18nKey) => string) {
  return {
    play: tr("player.play"),
    pause: tr("player.pause"),
    playShort: tr("player.playShort"),
    replay: tr("player.replay"),
    mute: tr("player.mute"),
    unmute: tr("player.unmute"),
    mutedFeedback: tr("player.mutedFeedback"),
    unmutedFeedback: tr("player.unmutedFeedback"),
    volume: tr("player.volume"),
    speed: tr("player.speed"),
    quality: tr("player.quality"),
    qualityAuto: tr("player.qualityAuto"),
    speedDefault: tr("player.speedDefault"),
    pipEnter: tr("player.pipEnter"),
    pipExit: tr("player.pipExit"),
    fullscreenEnter: tr("player.fullscreenEnter"),
    fullscreenExit: tr("player.fullscreenExit"),
    fetchingUrl: tr("player.fetchingUrl"),
    audioOnlyBanner: tr("player.audioOnlyBanner"),
    audioOnlyBadge: tr("player.audioOnlyBadge"),
    audioOnlyTitle: tr("player.audioOnlyTitle"),
    timelineAria: tr("player.timelineAria"),
    bufferingAria: tr("player.bufferingAria"),
    resumeFrom: tr("player.resumeFrom"),
    watchFromStart: tr("player.watchFromStart"),
    dismissResume: tr("player.dismissResume"),
    retry: tr("player.retry"),
    retrying: tr("player.retrying"),
    skipFailedSegment: tr("player.skipFailedSegment"),
    seekUnit5: tr("player.seekUnit5"),
    seekUnit10: tr("player.seekUnit10"),
    jumpPct: tr("player.jumpPct"),
    playPauseKey: tr("player.playPauseKey"),
    spaceKey: tr("player.spaceKey"),
    pipKey: tr("player.pipKey"),
    volumeKey: tr("player.volumeKey"),
    fullscreenKey: tr("player.fullscreenKey"),
    muteKey: tr("player.muteKey"),
    bufferTitle: tr("player.bufferTitle"),
    ttffTitle: tr("player.ttffTitle"),
    speedBoost2x: tr("player.speedBoost2x"),
  };
}

export type PlayerLabels = ReturnType<typeof getPlayerLabels>;
