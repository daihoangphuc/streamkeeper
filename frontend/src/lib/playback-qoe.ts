/**
 * Playback QoE measurement (TTFF / seek / stall / fragment duration).
 *
 * Pure state machine: the player feeds it timestamps/events, it produces a
 * capped summary payload for POST /recordings/{id}/playback-qoe. No PII, no
 * free text -- enums and numbers only, matching the backend schema.
 *
 * Definitions (Mux/CTA style):
 * - TTFF click: play intent -> first frame; mount: player mount -> ready.
 *   `preloaded` separates "buffered before the click" from a cold start.
 * - Seek latency: user commit (before coalescing) -> frame at target.
 *   Buffered and cold seeks are reported separately; superseded seeks are
 *   counted, never averaged in.
 * - Stall: waiting->playing only after first frame, outside seeks/pauses.
 *   Startup wait is TTFF, seek wait is seek latency -- neither is a stall.
 */

export type QoeEngine = "hlsjs" | "native" | "mp4";

export function qoeSampled(viewId: string, sampleRate: number): boolean {
  if (sampleRate >= 1) return true;
  if (sampleRate <= 0) return false;
  let hash = 0;
  for (let i = 0; i < viewId.length; i += 1) {
    hash = (hash * 31 + viewId.charCodeAt(i)) >>> 0;
  }
  return hash / 0xffffffff < sampleRate;
}

export function fragDurationStats(durationsSec: number[]): {
  medianMs: number | null;
  p95Ms: number | null;
} {
  const clean = durationsSec
    .filter((d) => Number.isFinite(d) && d > 0 && d <= 180)
    .sort((a, b) => a - b);
  if (clean.length === 0) return { medianMs: null, p95Ms: null };
  const at = (q: number) => clean[Math.min(clean.length - 1, Math.floor(q * clean.length))];
  return {
    medianMs: Math.round(at(0.5) * 1000),
    p95Ms: Math.round(at(0.95) * 1000),
  };
}

/**
 * Buffer sizing from the REAL fragment duration D and level bitrate B,
 * instead of the old hardcoded "20s segment" assumption (backend default is
 * 8s; older recordings may differ -- D is measured per recording).
 */
export function computeBufferConfig(
  fragDurationSec: number,
  bitrateBps: number,
): {
  backBufferLength: number;
  maxBufferLength: number;
  maxMaxBufferLength: number;
  maxBufferSize: number;
} {
  const d = Number.isFinite(fragDurationSec) && fragDurationSec > 0 ? fragDurationSec : 8;
  const ahead = Math.max(30, Math.min(60, (d <= 10 ? 6 : 3) * d));
  const back = Math.max(16, Math.min(30, 3 * d));
  const b = Number.isFinite(bitrateBps) && bitrateBps > 0 ? bitrateBps : 6_000_000;
  const twoFragsBytes = (2 * d * b) / 8;
  const maxBufferSize = Math.max(twoFragsBytes, Math.min(48 * 1000 * 1000, (ahead * b) / 8));
  return {
    backBufferLength: Math.round(back),
    maxBufferLength: Math.round(ahead),
    maxMaxBufferLength: Math.round(ahead),
    maxBufferSize: Math.round(maxBufferSize),
  };
}

const MAX_LIST = 20;

export class PlaybackQoeSession {
  readonly viewId: string;
  engine: QoeEngine = "hlsjs";
  private seq = 0;
  private mountAt: number;
  private readyAt: number | null = null;
  private clickAt: number | null = null;
  private firstFrameAt: number | null = null;
  private outcome: "played" | "abandoned" | "error" | "never_played" = "never_played";
  private attempts = 0;
  resume = false;

  private seekStartedAt: number | null = null;
  private seekBuffered = false;
  private seekCount = 0;
  private bufferedSeekCount = 0;
  private coldSeekCount = 0;
  private supersededSeeks = 0;
  private seekLatencyMs: number[] = [];
  private bufferedSeekLatencyMs: number[] = [];

  private stallStartedAt: number | null = null;
  private stallCount = 0;
  private stallDurationMs: number[] = [];

  private playStartedAt: number | null = null;
  private playMs = 0;
  private pauseCount = 0;
  ended = false;

  private fragCount = 0;
  private fragBytes = 0;
  private fragMedianMs: number | null = null;
  private fragP95Ms: number | null = null;
  private targetDurationS: number | null = null;
  levelBitrateBps = 0;
  levelWidth = 0;
  levelHeight = 0;
  levelsCount = 0;
  private levelSwitches = 0;
  bwEstimateBps = 0;

  private fatalErrors = 0;
  private networkErrors = 0;
  private mediaErrors = 0;
  private recoveries = 0;

  constructor(viewId: string, mountAt: number) {
    this.viewId = viewId;
    this.mountAt = mountAt;
  }

  recordAttempt(): void {
    this.attempts += 1;
  }

  recordReady(now: number): void {
    if (this.readyAt === null) this.readyAt = now;
  }

  recordPlayIntent(now: number): void {
    if (this.clickAt === null) this.clickAt = now;
    if (this.outcome === "never_played") this.outcome = "abandoned";
  }

  recordFirstFrame(now: number): void {
    if (this.firstFrameAt !== null) return;
    this.firstFrameAt = now;
    this.readyAt = this.readyAt ?? now;
    this.outcome = "played";
  }

  recordError(kind: "fatal" | "network" | "media"): void {
    if (kind === "fatal") {
      this.fatalErrors += 1;
      if (this.firstFrameAt === null) this.outcome = "error";
    } else if (kind === "network") {
      this.networkErrors += 1;
    } else {
      this.mediaErrors += 1;
    }
  }

  recordRecovery(): void {
    this.recoveries += 1;
  }

  recordSeekStart(now: number, buffered: boolean): void {
    if (this.seekStartedAt !== null) this.supersededSeeks += 1;
    this.seekStartedAt = now;
    this.seekBuffered = buffered;
    this.seekCount += 1;
    if (buffered) this.bufferedSeekCount += 1;
    else this.coldSeekCount += 1;
  }

  recordSeekFrame(now: number): void {
    if (this.seekStartedAt === null) return;
    const latency = Math.max(0, Math.round(now - this.seekStartedAt));
    const list = this.seekBuffered ? this.bufferedSeekLatencyMs : this.seekLatencyMs;
    if (list.length < MAX_LIST) list.push(latency);
    this.seekStartedAt = null;
  }

  recordSeekSuperseded(): void {
    if (this.seekStartedAt !== null) {
      this.supersededSeeks += 1;
      this.seekStartedAt = null;
    }
  }

  /** waiting event; ignored before first frame / during seek (not a stall). */
  recordWaiting(now: number, seeking: boolean): void {
    if (this.firstFrameAt === null || seeking || this.stallStartedAt !== null) return;
    this.stallStartedAt = now;
    this.stallCount += 1;
  }

  recordPlaying(now: number): void {
    if (this.stallStartedAt !== null) {
      const duration = Math.max(0, Math.round(now - this.stallStartedAt));
      if (this.stallDurationMs.length < MAX_LIST) this.stallDurationMs.push(duration);
      this.stallStartedAt = null;
    }
    if (this.playStartedAt === null) this.playStartedAt = now;
  }

  recordPause(now: number): void {
    if (this.playStartedAt !== null) {
      this.playMs += Math.max(0, now - this.playStartedAt);
      this.playStartedAt = null;
    }
    this.pauseCount += 1;
    // A stall interrupted by pause ends here; do not carry it across.
    if (this.stallStartedAt !== null) {
      const duration = Math.max(0, Math.round(now - this.stallStartedAt));
      if (this.stallDurationMs.length < MAX_LIST) this.stallDurationMs.push(duration);
      this.stallStartedAt = null;
    }
  }

  recordFragLoaded(bytes: number): void {
    this.fragCount += 1;
    if (Number.isFinite(bytes) && bytes > 0) this.fragBytes += bytes;
  }

  recordLevelLoaded(durationsSec: number[], targetDurationS: number | null): void {
    // Drop the final fragment: it is routinely short and skews the median
    // on short recordings.
    const stats = fragDurationStats(
      durationsSec.length > 2 ? durationsSec.slice(0, -1) : durationsSec,
    );
    if (stats.medianMs !== null) {
      this.fragMedianMs = stats.medianMs;
      this.fragP95Ms = stats.p95Ms;
    }
    if (targetDurationS && targetDurationS > 0) this.targetDurationS = targetDurationS;
  }

  recordLevelSwitch(): void {
    this.levelSwitches += 1;
  }

  get fragDurationMedianSec(): number | null {
    return this.fragMedianMs === null ? null : this.fragMedianMs / 1000;
  }

  buildPayload(
    reason: string,
    final: boolean,
    now: number,
    positionS: number,
    durationS: number,
    droppedFrames = 0,
    totalFrames = 0,
  ): Record<string, unknown> {
    this.seq += 1;
    const playMs =
      this.playMs + (this.playStartedAt !== null ? Math.max(0, now - this.playStartedAt) : 0);
    const nav =
      typeof navigator !== "undefined"
        ? (navigator as Navigator & { connection?: { effectiveType?: string; saveData?: boolean } })
        : undefined;
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
    const browser = /Edg\//.test(ua)
      ? "edge"
      : /Firefox\//.test(ua)
        ? "firefox"
        : /Chrome\//.test(ua)
          ? "chrome"
          : /Safari\//.test(ua)
            ? "safari"
            : "other";
    return {
      v: 1,
      view_id: this.viewId,
      seq: this.seq,
      final,
      reason,
      engine: this.engine,
      startup: {
        outcome: this.outcome,
        mount_to_ready_ms:
          this.readyAt === null ? null : Math.max(0, Math.round(this.readyAt - this.mountAt)),
        click_to_frame_ms:
          this.clickAt === null || this.firstFrameAt === null
            ? null
            : Math.max(0, Math.round(this.firstFrameAt - this.clickAt)),
        preloaded: this.readyAt !== null && this.clickAt !== null && this.readyAt <= this.clickAt,
        resume: this.resume,
        attempts: this.attempts,
      },
      seeks: {
        count: this.seekCount,
        buffered_count: this.bufferedSeekCount,
        cold_count: this.coldSeekCount,
        superseded_count: this.supersededSeeks,
        latency_ms: this.seekLatencyMs,
        buffered_latency_ms: this.bufferedSeekLatencyMs,
      },
      stalls: { count: this.stallCount, duration_ms: this.stallDurationMs },
      watch: {
        play_ms: Math.round(playMs),
        pause_count: this.pauseCount,
        ended: this.ended,
        position_s: Math.max(0, positionS || 0),
        duration_s: Math.max(0, durationS || 0),
      },
      frag: {
        count: this.fragCount,
        bytes: Math.round(this.fragBytes),
        duration_median_ms: this.fragMedianMs,
        duration_p95_ms: this.fragP95Ms,
        target_duration_s: this.targetDurationS,
        level_bitrate_bps: Math.round(this.levelBitrateBps),
        level_width: Math.round(this.levelWidth),
        level_height: Math.round(this.levelHeight),
        levels_count: this.levelsCount,
        level_switches: this.levelSwitches,
        bw_estimate_bps: Math.round(this.bwEstimateBps),
      },
      errors: {
        fatal_count: this.fatalErrors,
        network_count: this.networkErrors,
        media_count: this.mediaErrors,
        recoveries: this.recoveries,
      },
      client: {
        browser,
        mobile: /Mobi|Android|iPhone|iPad/.test(ua),
        effective_type: nav?.connection?.effectiveType ?? "",
        save_data: Boolean(nav?.connection?.saveData),
      },
      dropped_frames: droppedFrames,
      total_frames: totalFrames,
    };
  }
}
