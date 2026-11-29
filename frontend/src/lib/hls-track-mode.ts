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

export type TimeRange = {
  start: number;
  end: number;
};

export type FragmentMetaLike = {
  start?: number;
  duration?: number;
  title?: string | null;
};

export function extractAudioOnlyRanges(
  fragments: ReadonlyArray<FragmentMetaLike> | null | undefined,
): TimeRange[] {
  if (!fragments || fragments.length === 0) return [];
  const raw: TimeRange[] = [];
  for (const f of fragments) {
    if (
      typeof f?.title === "string" &&
      f.title.trim() === "sk:audio" &&
      typeof f.start === "number" &&
      Number.isFinite(f.start) &&
      typeof f.duration === "number" &&
      Number.isFinite(f.duration) &&
      f.duration > 0
    ) {
      raw.push({ start: f.start, end: f.start + f.duration });
    }
  }
  if (raw.length === 0) return [];
  raw.sort((a, b) => a.start - b.start);
  const merged: TimeRange[] = [raw[0]];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = raw[i];
    if (curr.start <= prev.end + 0.5) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

export function trackModeAtTime(
  ranges: ReadonlyArray<TimeRange>,
  timeSec: number,
  toleranceSec = 0.25,
): "av" | "audio" {
  if (!Number.isFinite(timeSec) || ranges.length === 0) return "av";
  for (const r of ranges) {
    if (timeSec >= r.start - toleranceSec && timeSec <= r.end + toleranceSec) {
      return "audio";
    }
  }
  return "av";
}
