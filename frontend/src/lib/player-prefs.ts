/**
 * Pure helpers for player preferences, recordings UI preferences, and timeline tooltip clamping.
 */

export const PLAYER_PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export const RECORDINGS_PAGE_SIZES = [12, 24, 48, 100] as const;

export type PlaybackRateOption = (typeof PLAYER_PLAYBACK_RATES)[number];
export type RecordingsPageSize = (typeof RECORDINGS_PAGE_SIZES)[number];

export type PlayerPrefs = {
  volume: number;
  muted: boolean;
  playbackRate: number;
};

export type RecordingsUiPrefs = {
  view: "grid" | "list";
  limit: RecordingsPageSize;
};

type ReadableStorage = Pick<Storage, "getItem">;
type WritableStorage = Pick<Storage, "getItem" | "setItem">;

const PLAYER_PREFS_KEY = "streamkeeper.player.prefs.v1";
const RECORDINGS_UI_PREFS_KEY = "streamkeeper.recordings.ui.v1";

const DEFAULT_PLAYER_PREFS: PlayerPrefs = {
  volume: 1,
  muted: false,
  playbackRate: 1,
};

const DEFAULT_RECORDINGS_UI_PREFS: RecordingsUiPrefs = {
  view: "grid",
  limit: 24,
};

let cachedStorageRef: ReadableStorage | null = null;
let cachedPlayerPrefs: PlayerPrefs | null = null;
let cachedRecordingsUiPrefs: RecordingsUiPrefs | null = null;
let cachedWatchMap: Record<string, WatchProgressEntry> | null = null;
let storageListenerAttached = false;

function ensureStorageCacheSync(target: ReadableStorage | null): boolean {
  if (typeof window === "undefined") return false;
  let browserStorage: ReadableStorage | null = null;
  try {
    browserStorage = window.localStorage;
  } catch {
    return false;
  }
  if (!browserStorage || target !== browserStorage) return false;

  if (!storageListenerAttached && typeof window.addEventListener === "function") {
    storageListenerAttached = true;
    window.addEventListener("storage", (e) => {
      if (e.key === PLAYER_PREFS_KEY || e.key === null) cachedPlayerPrefs = null;
      if (e.key === RECORDINGS_UI_PREFS_KEY || e.key === null) cachedRecordingsUiPrefs = null;
      if (e.key === WATCH_PROGRESS_KEY || e.key === null) cachedWatchMap = null;
    });
  }

  if (cachedStorageRef !== browserStorage) {
    cachedStorageRef = browserStorage;
    cachedPlayerPrefs = null;
    cachedRecordingsUiPrefs = null;
    cachedWatchMap = null;
  }
  return true;
}

function resolveReadableStorage(storage?: ReadableStorage | null): ReadableStorage | null {
  if (storage !== undefined) return storage;
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function resolveWritableStorage(storage?: WritableStorage | null): WritableStorage | null {
  if (storage !== undefined) return storage;
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function normalizePlayerPrefs(raw: Partial<PlayerPrefs> | null | undefined): PlayerPrefs {
  const volume =
    typeof raw?.volume === "number" && Number.isFinite(raw.volume)
      ? Math.min(1, Math.max(0, raw.volume))
      : DEFAULT_PLAYER_PREFS.volume;
  const muted = typeof raw?.muted === "boolean" ? raw.muted : DEFAULT_PLAYER_PREFS.muted;
  const playbackRate =
    typeof raw?.playbackRate === "number" &&
    PLAYER_PLAYBACK_RATES.includes(raw.playbackRate as PlaybackRateOption)
      ? raw.playbackRate
      : DEFAULT_PLAYER_PREFS.playbackRate;
  return { volume, muted, playbackRate };
}

function normalizeRecordingsUiPrefs(
  raw: Partial<RecordingsUiPrefs> | null | undefined,
): RecordingsUiPrefs {
  const view =
    raw?.view === "list" || raw?.view === "grid" ? raw.view : DEFAULT_RECORDINGS_UI_PREFS.view;
  const limit =
    typeof raw?.limit === "number" &&
    RECORDINGS_PAGE_SIZES.includes(raw.limit as RecordingsPageSize)
      ? (raw.limit as RecordingsPageSize)
      : DEFAULT_RECORDINGS_UI_PREFS.limit;
  return { view, limit };
}

export function loadPlayerPrefs(storage?: ReadableStorage | null): PlayerPrefs {
  const target = resolveReadableStorage(storage);
  if (!target) return { ...DEFAULT_PLAYER_PREFS };
  const useCache = ensureStorageCacheSync(target);
  if (useCache && cachedPlayerPrefs) return { ...cachedPlayerPrefs };
  try {
    const text = target.getItem(PLAYER_PREFS_KEY);
    if (!text) {
      const def = { ...DEFAULT_PLAYER_PREFS };
      if (useCache) cachedPlayerPrefs = def;
      return { ...def };
    }
    const parsed = JSON.parse(text) as Partial<PlayerPrefs>;
    const normalized = normalizePlayerPrefs(parsed);
    if (useCache) cachedPlayerPrefs = normalized;
    return { ...normalized };
  } catch {
    return { ...DEFAULT_PLAYER_PREFS };
  }
}

export function savePlayerPrefs(
  patch: Partial<PlayerPrefs>,
  storage?: WritableStorage | null,
): PlayerPrefs {
  const target = resolveWritableStorage(storage);
  const current = loadPlayerPrefs(target);
  const next = normalizePlayerPrefs({ ...current, ...patch });
  if (ensureStorageCacheSync(target)) {
    cachedPlayerPrefs = next;
  }
  if (target) {
    try {
      target.setItem(PLAYER_PREFS_KEY, JSON.stringify(next));
    } catch {
      /* ignore storage quota / privacy errors */
    }
  }
  return { ...next };
}

export function loadRecordingsUiPrefs(storage?: ReadableStorage | null): RecordingsUiPrefs {
  const target = resolveReadableStorage(storage);
  if (!target) return { ...DEFAULT_RECORDINGS_UI_PREFS };
  const useCache = ensureStorageCacheSync(target);
  if (useCache && cachedRecordingsUiPrefs) return { ...cachedRecordingsUiPrefs };
  try {
    const text = target.getItem(RECORDINGS_UI_PREFS_KEY);
    if (!text) {
      const def = { ...DEFAULT_RECORDINGS_UI_PREFS };
      if (useCache) cachedRecordingsUiPrefs = def;
      return { ...def };
    }
    const parsed = JSON.parse(text) as Partial<RecordingsUiPrefs>;
    const normalized = normalizeRecordingsUiPrefs(parsed);
    if (useCache) cachedRecordingsUiPrefs = normalized;
    return { ...normalized };
  } catch {
    return { ...DEFAULT_RECORDINGS_UI_PREFS };
  }
}

export function saveRecordingsUiPrefs(
  patch: Partial<RecordingsUiPrefs>,
  storage?: WritableStorage | null,
): RecordingsUiPrefs {
  const target = resolveWritableStorage(storage);
  const current = loadRecordingsUiPrefs(target);
  const next = normalizeRecordingsUiPrefs({ ...current, ...patch });
  if (ensureStorageCacheSync(target)) {
    cachedRecordingsUiPrefs = next;
  }
  if (target) {
    try {
      target.setItem(RECORDINGS_UI_PREFS_KEY, JSON.stringify(next));
    } catch {
      /* ignore storage quota / privacy errors */
    }
  }
  return { ...next };
}

export function clampTooltipPct(rawPct: number, marginPct = 7): number {
  if (!Number.isFinite(rawPct)) return 50;
  const safeMargin = Number.isFinite(marginPct) ? Math.min(45, Math.max(0, marginPct)) : 7;
  return Math.min(100 - safeMargin, Math.max(safeMargin, rawPct));
}

const WATCH_PROGRESS_KEY = "streamkeeper.watch.progress.v1";
const MAX_WATCH_ENTRIES = 120;

export type WatchProgressEntry = {
  time: number;
  duration: number;
  updatedAt: number;
};

function isValidWatchEntry(raw: unknown): raw is WatchProgressEntry {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.time === "number" &&
    Number.isFinite(obj.time) &&
    obj.time >= 0 &&
    typeof obj.duration === "number" &&
    Number.isFinite(obj.duration) &&
    obj.duration >= 0 &&
    typeof obj.updatedAt === "number" &&
    Number.isFinite(obj.updatedAt) &&
    obj.updatedAt >= 0
  );
}

export function loadWatchProgressMap(
  storage?: ReadableStorage | null,
): Record<string, WatchProgressEntry> {
  const target = resolveReadableStorage(storage);
  if (!target) return {};
  const useCache = ensureStorageCacheSync(target);
  if (useCache && cachedWatchMap) return { ...cachedWatchMap };
  try {
    const raw = target.getItem(WATCH_PROGRESS_KEY);
    if (!raw) {
      if (useCache) cachedWatchMap = {};
      return {};
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      if (useCache) cachedWatchMap = {};
      return {};
    }
    const out: Record<string, WatchProgressEntry> = {};
    for (const [id, entry] of Object.entries(parsed)) {
      if (id && isValidWatchEntry(entry)) {
        out[id] = {
          time: entry.time,
          duration: entry.duration,
          updatedAt: entry.updatedAt,
        };
      }
    }
    if (useCache) cachedWatchMap = out;
    return useCache ? { ...out } : out;
  } catch {
    return {};
  }
}

export function getWatchProgress(
  recordingId: string,
  storage?: ReadableStorage | null,
): WatchProgressEntry | null {
  if (!recordingId) return null;
  const target = resolveReadableStorage(storage);
  if (!target) return null;
  if (ensureStorageCacheSync(target) && cachedWatchMap) {
    return cachedWatchMap[recordingId] ?? null;
  }
  const map = loadWatchProgressMap(target);
  return map[recordingId] ?? null;
}

export function getResumeSeconds(entry: WatchProgressEntry | null | undefined): number | null {
  if (!entry || !Number.isFinite(entry.time) || entry.time < 5) return null;
  if (
    Number.isFinite(entry.duration) &&
    entry.duration > 0 &&
    (entry.time / entry.duration >= 0.96 || entry.duration - entry.time <= 5)
  ) {
    return null;
  }
  return Math.floor(entry.time);
}

export function getWatchProgressPct(
  recordingId: string,
  fallbackDurationSec?: number | null,
  storage?: ReadableStorage | null,
): number {
  const entry = getWatchProgress(recordingId, storage);
  if (!entry) return 0;
  const dur =
    entry.duration > 0
      ? entry.duration
      : fallbackDurationSec && Number.isFinite(fallbackDurationSec) && fallbackDurationSec > 0
        ? fallbackDurationSec
        : 0;
  if (dur <= 0) return 0;
  return Math.min(100, Math.max(0, (entry.time / dur) * 100));
}

export function saveWatchProgress(
  recordingId: string,
  timeSec: number,
  durationSec: number,
  storage?: WritableStorage | null,
  nowMs = Date.now(),
): void {
  if (
    !recordingId ||
    !Number.isFinite(timeSec) ||
    timeSec < 3 ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0
  ) {
    return;
  }
  const target = resolveWritableStorage(storage);
  if (!target) return;

  let clampedTime = Math.min(durationSec, Math.max(0, timeSec));
  if (clampedTime / durationSec >= 0.96 || durationSec - clampedTime <= 5) {
    clampedTime = durationSec;
  }

  const map = loadWatchProgressMap(target);
  map[recordingId] = {
    time: Number(clampedTime.toFixed(2)),
    duration: Number(durationSec.toFixed(2)),
    updatedAt: Number.isFinite(nowMs) ? nowMs : Date.now(),
  };

  const keys = Object.keys(map);
  if (keys.length > MAX_WATCH_ENTRIES) {
    const oldestFirst = keys.sort((a, b) => map[a].updatedAt - map[b].updatedAt);
    const excess = oldestFirst.length - MAX_WATCH_ENTRIES;
    for (let i = 0; i < excess; i++) {
      delete map[oldestFirst[i]];
    }
  }

  if (ensureStorageCacheSync(target)) {
    cachedWatchMap = { ...map };
  }
  try {
    target.setItem(WATCH_PROGRESS_KEY, JSON.stringify(map));
  } catch {
    /* ignore storage quota / privacy errors */
  }
}

export function clearWatchProgress(recordingId: string, storage?: WritableStorage | null): void {
  if (!recordingId) return;
  const target = resolveWritableStorage(storage);
  if (!target) return;
  const map = loadWatchProgressMap(target);
  if (!(recordingId in map)) return;
  delete map[recordingId];
  if (ensureStorageCacheSync(target)) {
    cachedWatchMap = { ...map };
  }
  try {
    target.setItem(WATCH_PROGRESS_KEY, JSON.stringify(map));
  } catch {
    /* ignore storage quota / privacy errors */
  }
}

export type BufferedTimeRange = {
  start: number;
  end: number;
};

export function isTimeInBufferedRanges(
  ranges: ReadonlyArray<BufferedTimeRange>,
  targetSec: number,
  marginSec = 0.25,
): boolean {
  if (!Number.isFinite(targetSec) || targetSec < 0 || !ranges.length) return false;
  const safeMargin = Number.isFinite(marginSec) ? Math.max(0, marginSec) : 0.25;
  for (const r of ranges) {
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start) continue;
    if (targetSec >= r.start && targetSec + safeMargin <= r.end) {
      return true;
    }
  }
  return false;
}

export type HoverWarmGateState = {
  lastBucket: number;
  lastSentAt: number;
};

export function shouldDispatchHoverWarm(
  state: HoverWarmGateState,
  targetSec: number,
  nowMs: number,
  opts?: {
    bucketSec?: number;
    minIntervalMs?: number;
    sameBucketCooldownMs?: number;
  },
): { shouldSend: boolean; bucket: number } {
  if (!Number.isFinite(targetSec) || targetSec <= 0 || !Number.isFinite(nowMs)) {
    return { shouldSend: false, bucket: state.lastBucket };
  }
  const bucketSec =
    opts?.bucketSec !== undefined && Number.isFinite(opts.bucketSec) && opts.bucketSec > 0
      ? opts.bucketSec
      : 8;
  const minIntervalMs =
    opts?.minIntervalMs !== undefined &&
    Number.isFinite(opts.minIntervalMs) &&
    opts.minIntervalMs >= 0
      ? opts.minIntervalMs
      : 1200;
  const sameBucketCooldownMs =
    opts?.sameBucketCooldownMs !== undefined &&
    Number.isFinite(opts.sameBucketCooldownMs) &&
    opts.sameBucketCooldownMs >= 0
      ? opts.sameBucketCooldownMs
      : 15000;

  const bucket = Math.floor(targetSec / bucketSec);
  if (state.lastBucket >= 0 && Number.isFinite(state.lastSentAt)) {
    const elapsed = nowMs - state.lastSentAt;
    if (bucket === state.lastBucket && elapsed < sameBucketCooldownMs) {
      return { shouldSend: false, bucket };
    }
    if (bucket !== state.lastBucket && elapsed < minIntervalMs) {
      return { shouldSend: false, bucket };
    }
  }
  return { shouldSend: true, bucket };
}

export function shouldDispatchPlayheadAheadWarm(
  state: HoverWarmGateState,
  frontierSec: number,
  durationSec: number,
  nowMs: number,
  opts?: {
    bucketSec?: number;
    minIntervalMs?: number;
    sameBucketCooldownMs?: number;
  },
): { shouldSend: boolean; bucket: number } {
  if (!Number.isFinite(frontierSec) || frontierSec <= 0 || !Number.isFinite(nowMs)) {
    return { shouldSend: false, bucket: state.lastBucket };
  }
  if (Number.isFinite(durationSec) && durationSec > 0 && frontierSec >= durationSec - 2) {
    return { shouldSend: false, bucket: state.lastBucket };
  }
  return shouldDispatchHoverWarm(state, frontierSec, nowMs, {
    bucketSec: opts?.bucketSec ?? 20,
    minIntervalMs: opts?.minIntervalMs ?? 4_000,
    sameBucketCooldownMs: opts?.sameBucketCooldownMs ?? 30_000,
  });
}

export function shouldDispatchSeekWarm(
  state: HoverWarmGateState,
  targetSec: number,
  nowMs: number,
  opts?: {
    bucketSec?: number;
    minIntervalMs?: number;
    sameBucketCooldownMs?: number;
  },
): { shouldSend: boolean; bucket: number; deferMs: number } {
  if (!Number.isFinite(targetSec) || targetSec <= 0 || !Number.isFinite(nowMs)) {
    return { shouldSend: false, bucket: state.lastBucket, deferMs: 0 };
  }
  const bucketSec =
    opts?.bucketSec !== undefined && Number.isFinite(opts.bucketSec) && opts.bucketSec > 0
      ? opts.bucketSec
      : 10;
  const minIntervalMs =
    opts?.minIntervalMs !== undefined &&
    Number.isFinite(opts.minIntervalMs) &&
    opts.minIntervalMs >= 0
      ? opts.minIntervalMs
      : 600;
  const sameBucketCooldownMs =
    opts?.sameBucketCooldownMs !== undefined &&
    Number.isFinite(opts.sameBucketCooldownMs) &&
    opts.sameBucketCooldownMs >= 0
      ? opts.sameBucketCooldownMs
      : 8_000;

  const bucket = Math.floor(targetSec / bucketSec);
  if (state.lastBucket >= 0 && Number.isFinite(state.lastSentAt)) {
    const elapsed = nowMs - state.lastSentAt;
    if (bucket === state.lastBucket && elapsed < sameBucketCooldownMs) {
      return { shouldSend: false, bucket, deferMs: 0 };
    }
    if (bucket !== state.lastBucket && elapsed < minIntervalMs) {
      return {
        shouldSend: false,
        bucket,
        deferMs: Math.max(50, Math.ceil(minIntervalMs - elapsed)),
      };
    }
  }
  return { shouldSend: true, bucket, deferMs: 0 };
}

export function computeSeekHintBackoffUntil(
  nowMs: number,
  retryAfterSeconds?: number | null,
): number {
  const safeNow = Number.isFinite(nowMs) ? nowMs : 0;
  const rawSec =
    typeof retryAfterSeconds === "number" &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
      ? retryAfterSeconds
      : 15;
  const clampedMs = Math.min(65_000, Math.max(5_000, Math.ceil(rawSec * 1000)));
  return safeNow + clampedMs;
}

export function bufferedAheadSeconds(
  ranges: ReadonlyArray<BufferedTimeRange>,
  currentTime: number,
): number {
  if (!Number.isFinite(currentTime) || currentTime < 0 || !ranges.length) return 0;
  for (const r of ranges) {
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start) continue;
    if (currentTime >= r.start - 0.1 && currentTime <= r.end) {
      return Math.max(0, r.end - currentTime);
    }
  }
  return 0;
}

export function findBufferedGapJumpTarget(
  ranges: ReadonlyArray<BufferedTimeRange>,
  currentTime: number,
  opts?: {
    minGapSec?: number;
    maxGapSec?: number;
    leadInSec?: number;
  },
): number | null {
  if (!Number.isFinite(currentTime) || currentTime < 0 || !ranges.length) return null;
  const minGap = opts?.minGapSec ?? 0.05;
  const maxGap = opts?.maxGapSec ?? 1.5;
  const leadIn = opts?.leadInSec ?? 0.04;

  // If currentTime is already comfortably inside a buffered range (> 0.15s runway),
  // no discontinuity gap jump is needed.
  for (const r of ranges) {
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start) continue;
    if (currentTime >= r.start && currentTime + 0.15 < r.end) {
      return null;
    }
  }

  let bestStart: number | null = null;
  for (const r of ranges) {
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start) continue;
    const gap = r.start - currentTime;
    if (gap >= minGap && gap <= maxGap && r.end - r.start > leadIn + 0.05) {
      if (bestStart === null || r.start < bestStart) {
        bestStart = r.start;
      }
    }
  }
  return bestStart !== null ? bestStart + leadIn : null;
}

export type SeekLoopState = {
  anchorSec: number;
  timestamps: number[];
  escapeLevel: number;
  lastEscapeAt: number;
};

export function createSeekLoopState(): SeekLoopState {
  return {
    anchorSec: -1,
    timestamps: [],
    escapeLevel: 0,
    lastEscapeAt: -Infinity,
  };
}

export function resetSeekLoopState(state: SeekLoopState): void {
  state.anchorSec = -1;
  state.timestamps.length = 0;
  state.escapeLevel = 0;
  state.lastEscapeAt = -Infinity;
}

/**
 * Detects an involuntary MSE / GapController seek-jitter loop where the video
 * element fires repeated `seeking` events clustered around the same timestamp
 * without making forward playback progress.
 */
export function recordSeekLoopEvent(
  state: SeekLoopState,
  targetSec: number,
  nowMs: number,
  opts?: {
    windowMs?: number;
    radiusSec?: number;
    threshold?: number;
    cooldownMs?: number;
  },
): { triggered: boolean; count: number; escapeLevel: number } {
  if (!Number.isFinite(targetSec) || targetSec < 0 || !Number.isFinite(nowMs)) {
    return { triggered: false, count: 0, escapeLevel: state.escapeLevel };
  }
  const windowMs =
    opts?.windowMs !== undefined && Number.isFinite(opts.windowMs) && opts.windowMs > 0
      ? opts.windowMs
      : 2_500;
  const radiusSec =
    opts?.radiusSec !== undefined && Number.isFinite(opts.radiusSec) && opts.radiusSec > 0
      ? opts.radiusSec
      : 0.5;
  const threshold =
    opts?.threshold !== undefined && Number.isFinite(opts.threshold) && opts.threshold >= 2
      ? Math.floor(opts.threshold)
      : 5;
  const cooldownMs =
    opts?.cooldownMs !== undefined && Number.isFinite(opts.cooldownMs) && opts.cooldownMs >= 0
      ? opts.cooldownMs
      : 1_500;

  if (state.anchorSec < 0 || Math.abs(targetSec - state.anchorSec) > radiusSec) {
    state.anchorSec = targetSec;
    state.timestamps.length = 0;
    state.timestamps.push(nowMs);
    if (nowMs - state.lastEscapeAt > windowMs * 4) {
      state.escapeLevel = 0;
    }
    return { triggered: false, count: 1, escapeLevel: state.escapeLevel };
  }

  const cutoff = nowMs - windowMs;
  let keepFrom = 0;
  while (keepFrom < state.timestamps.length && state.timestamps[keepFrom] < cutoff) {
    keepFrom++;
  }
  if (keepFrom > 0) {
    state.timestamps.splice(0, keepFrom);
  }
  state.timestamps.push(nowMs);
  const count = state.timestamps.length;

  if (count >= threshold && nowMs - state.lastEscapeAt >= cooldownMs) {
    state.escapeLevel = Math.min(3, state.escapeLevel + 1);
    state.lastEscapeAt = nowMs;
    state.timestamps.length = 0;
    return { triggered: true, count, escapeLevel: state.escapeLevel };
  }
  return { triggered: false, count, escapeLevel: state.escapeLevel };
}
