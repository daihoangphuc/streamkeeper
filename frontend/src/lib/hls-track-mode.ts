export type MediaTrackMode = "unknown" | "av" | "audio";

export type ElementaryStreamsLike =
  | {
      audio?: unknown;
      video?: unknown;
      audiovideo?: unknown;
    }
  | null
  | undefined;

export type BufferCodecsLike =
  | {
      audio?: unknown;
      video?: unknown;
      audiovideo?: unknown;
      tracks?: ElementaryStreamsLike;
    }
  | null
  | undefined;

export function detectFragTrackMode(elementaryStreams: ElementaryStreamsLike): MediaTrackMode {
  if (!elementaryStreams) return "unknown";
  if (elementaryStreams.video || elementaryStreams.audiovideo) return "av";
  if (elementaryStreams.audio) return "audio";
  return "unknown";
}

export function detectCodecTrackMode(codecsData: BufferCodecsLike): MediaTrackMode {
  if (!codecsData) return "unknown";
  const direct = detectFragTrackMode(codecsData);
  if (direct !== "unknown") return direct;
  return detectFragTrackMode(codecsData.tracks);
}

export function fragCoversTime(
  fragStart: number,
  fragEnd: number,
  currentTime: number,
  toleranceSec = 1.5,
): boolean {
  if (!Number.isFinite(fragStart) || !Number.isFinite(fragEnd) || !Number.isFinite(currentTime)) {
    return false;
  }
  return currentTime >= fragStart - toleranceSec && currentTime <= fragEnd + toleranceSec;
}

export function shouldSwitchTrackMode(
  currentMode: MediaTrackMode,
  fragMode: MediaTrackMode,
  opts: {
    targetTime: number;
    nowMs: number;
    lastSwitch?: { mode: "av" | "audio"; time: number; at: number } | null;
    cooldownMs?: number;
  },
): fragMode is "av" | "audio" {
  if (currentMode === "unknown" || fragMode === "unknown" || currentMode === fragMode) {
    return false;
  }
  const cooldownMs = opts.cooldownMs ?? 2_500;
  const last = opts.lastSwitch;
  if (
    last &&
    last.mode === fragMode &&
    opts.nowMs - last.at < cooldownMs &&
    Math.abs(last.time - opts.targetTime) <= 2.0
  ) {
    return false;
  }
  return true;
}
