import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { TargetOut } from "@/lib/api-types";
import { targetsRepository } from "@/lib/repositories/targets";
import { openEventStream, type EventStreamStatus } from "@/lib/events-stream";
import { hasAnyAuthCredential, subscribeAuthChange } from "@/lib/auth-token";
import { qk } from "@/lib/queries";
import {
  patchRecordingInCache,
  patchTargetLiveInCache,
  removeRecordingsFromCache,
} from "@/lib/live-cache-patch";
import {
  getGlobalQueryClient,
  invalidateLiveQueries,
  registerCachePurger,
  scheduleCalmReconcile,
} from "@/lib/query-client";

export type LiveEvent = {
  id: string;
  at: string;
  type: string;
  target: { id: string; username: string; platform: string } | null;
  message: string;
};

export type UploadProgress = {
  session_id: string;
  target_id: string | null;
  phase: string;
  done: number;
  total: number;
  bytes_done: number;
  bytes_total: number;
  percent: number;
  eta_seconds: number | null;
  at: number;
};

export type DeleteProgress = {
  recording_id: string;
  done: number;
  total: number;
  percent: number;
  state: string;
  error: string | null;
  at: number;
};

type FeedState = {
  events: LiveEvent[];
  liveOverrides: Record<string, boolean>;
  paused: boolean;
  status: EventStreamStatus;
  error: string | null;
};

type ProgressState = {
  uploadProgressByTarget: Record<string, UploadProgress>;
  uploadProgressBySession: Record<string, UploadProgress>;
  deleteProgressByRecording: Record<string, DeleteProgress>;
};

const INITIAL_FEED_STATE: FeedState = {
  events: [],
  liveOverrides: {},
  paused: false,
  status: "connecting",
  error: null,
};

const INITIAL_PROGRESS_STATE: ProgressState = {
  uploadProgressByTarget: {},
  uploadProgressBySession: {},
  deleteProgressByRecording: {},
};

let feedState: FeedState = { ...INITIAL_FEED_STATE };
let progressState: ProgressState = { ...INITIAL_PROGRESS_STATE };

const feedListeners = new Set<() => void>();
const progressListeners = new Set<() => void>();

const subscribeFeed = (cb: () => void) => {
  feedListeners.add(cb);
  return () => {
    feedListeners.delete(cb);
  };
};

const subscribeProgress = (cb: () => void) => {
  progressListeners.add(cb);
  return () => {
    progressListeners.delete(cb);
  };
};

const setFeed = (patch: Partial<FeedState>) => {
  feedState = { ...feedState, ...patch };
  feedListeners.forEach((l) => l());
};

const setProgress = (patch: Partial<ProgressState>) => {
  progressState = { ...progressState, ...patch };
  progressListeners.forEach((l) => l());
};

const getFeedSnapshot = () => feedState;
const getLiveOverridesSnapshot = () => feedState.liveOverrides;
const getDeleteProgressMapSnapshot = () => progressState.deleteProgressByRecording;

const togglePaused = () => setFeed({ paused: !feedState.paused });
const clearEvents = () => setFeed({ events: [] });

let counter = 0;
let closeStream: (() => void) | null = null;
let knownTargets: TargetOut[] = [];
let activeStream = false;
let hasReceivedSnapshot = false;
let activeConsumers = 0;
let teardownTimer: number | null = null;

// Multi-tab SSE multiplexing (BroadcastChannel + Web Locks API):
// Opening N browser tabs keeps only 1 upstream SSE connection to the 1 GB VPS
// and fans out frames to follower tabs; if the leader tab closes, the OS/browser
// releases the Web Lock immediately and a follower transparently promotes itself.
const SSE_CHANNEL_NAME = "streamkeeper-sse-v1";
const SSE_LOCK_NAME = "streamkeeper-sse-leader";
let sseChannel: BroadcastChannel | null = null;
let releaseLeaderLock: (() => void) | null = null;
let leaderAbortController: AbortController | null = null;
let isLeaderTab = false;

type SseBroadcastMessage =
  | { kind: "open" }
  | { kind: "snapshot"; snapshot: { sessions: unknown[]; deleting_recordings: unknown[] } }
  | { kind: "frame"; frame: Record<string, unknown> }
  | { kind: "error"; message: string; hint?: string }
  | { kind: "leader_closed" };

const pendingTimeouts = new Set<number>();

function safeSetTimeout(fn: () => void, ms: number): number {
  const id = window.setTimeout(() => {
    pendingTimeouts.delete(id);
    fn();
  }, ms);
  pendingTimeouts.add(id);
  return id;
}

function broadcastSse(msg: SseBroadcastMessage): void {
  if (!sseChannel) return;
  try {
    sseChannel.postMessage(msg);
  } catch {
    /* channel closed */
  }
}

function teardown() {
  if (teardownTimer !== null) {
    window.clearTimeout(teardownTimer);
    teardownTimer = null;
  }
  for (const id of pendingTimeouts) {
    window.clearTimeout(id);
  }
  pendingTimeouts.clear();
  if (leaderAbortController) {
    leaderAbortController.abort();
    leaderAbortController = null;
  }
  if (closeStream) {
    closeStream();
    closeStream = null;
  }
  if (isLeaderTab) {
    isLeaderTab = false;
    broadcastSse({ kind: "leader_closed" });
  }
  if (releaseLeaderLock) {
    const release = releaseLeaderLock;
    releaseLeaderLock = null;
    release();
  }
  if (sseChannel) {
    try {
      sseChannel.close();
    } catch {
      /* ignore */
    }
    sseChannel = null;
  }
  activeStream = false;
  hasReceivedSnapshot = false;
}

registerCachePurger(() => {
  teardown();
  knownTargets = [];
  counter = 0;
  setFeed({
    ...INITIAL_FEED_STATE,
    status: "disabled",
  });
  setProgress({ ...INITIAL_PROGRESS_STATE });
});

function push(event: LiveEvent, live?: boolean) {
  let nextOverrides = feedState.liveOverrides;
  if (event.target && live !== undefined && feedState.liveOverrides[event.target.id] !== live) {
    nextOverrides = { ...feedState.liveOverrides, [event.target.id]: live };
  }
  setFeed({
    events: [event, ...feedState.events].slice(0, 60),
    liveOverrides: nextOverrides,
  });
}

function frameToEvent(frame: Record<string, unknown>): LiveEvent {
  const type = typeof frame.type === "string" ? frame.type : "event";
  const targetId = typeof frame.target_id === "string" ? frame.target_id : null;
  const qc = getGlobalQueryClient();
  const liveTargets =
    qc?.getQueryData<TargetOut[]>(qk.targets("all")) ?? qc?.getQueryData<TargetOut[]>(qk.targets());
  const sourceTargets = liveTargets && liveTargets.length > 0 ? liveTargets : knownTargets;
  const known = targetId ? sourceTargets.find((t) => t.id === targetId) : undefined;
  const status = typeof frame.status === "string" ? frame.status : null;
  return {
    id: `sse_${Date.now()}_${++counter}`,
    at: typeof frame.at === "string" ? frame.at : new Date().toISOString(),
    type,
    target: known
      ? { id: known.id, username: known.username, platform: known.platform }
      : targetId
        ? { id: targetId, username: targetId.slice(0, 8), platform: "" }
        : null,
    message: status ?? JSON.stringify(frame).slice(0, 120),
  };
}

const num = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);

function applyProgressFrame(frame: Record<string, unknown>): boolean {
  const type = str(frame.type);

  if (type === "session.upload_progress") {
    const framePhase = str(frame.phase);
    if (framePhase === "recording") return false;

    const sessionId = str(frame.session_id);
    if (!sessionId) return false;
    const total = num(frame.total);
    const done = num(frame.done);
    const percent = num(frame.percent, total > 0 ? (done / total) * 100 : 0);
    const entry: UploadProgress = {
      session_id: sessionId,
      target_id: typeof frame.target_id === "string" ? frame.target_id : null,
      phase: str(frame.phase, "uploading"),
      done,
      total,
      bytes_done: num(frame.bytes_done),
      bytes_total: num(frame.bytes_total),
      percent: Math.max(0, Math.min(100, percent)),
      eta_seconds:
        typeof frame.eta_seconds === "number" && Number.isFinite(frame.eta_seconds)
          ? Math.round(frame.eta_seconds)
          : null,
      at: Date.now(),
    };
    const bySession = { ...progressState.uploadProgressBySession, [sessionId]: entry };
    const byTarget = entry.target_id
      ? { ...progressState.uploadProgressByTarget, [entry.target_id]: entry }
      : progressState.uploadProgressByTarget;
    setProgress({ uploadProgressBySession: bySession, uploadProgressByTarget: byTarget });
    return true;
  }

  if (type === "session.completed" || type === "session.failed") {
    const sessionId = str(frame.session_id);
    const existing = sessionId ? progressState.uploadProgressBySession[sessionId] : undefined;
    if (existing) {
      const finished: UploadProgress = {
        ...existing,
        phase: type === "session.failed" ? "failed" : "done",
        percent: type === "session.failed" ? existing.percent : 100,
        eta_seconds: 0,
        at: Date.now(),
      };
      const bySession = { ...progressState.uploadProgressBySession, [sessionId]: finished };
      const byTarget = finished.target_id
        ? { ...progressState.uploadProgressByTarget, [finished.target_id]: finished }
        : progressState.uploadProgressByTarget;
      setProgress({ uploadProgressBySession: bySession, uploadProgressByTarget: byTarget });
      safeSetTimeout(() => {
        const nextSession = { ...progressState.uploadProgressBySession };
        delete nextSession[sessionId];
        let nextTarget = progressState.uploadProgressByTarget;
        if (finished.target_id && nextTarget[finished.target_id]?.session_id === sessionId) {
          nextTarget = { ...nextTarget };
          delete nextTarget[finished.target_id];
        }
        setProgress({ uploadProgressBySession: nextSession, uploadProgressByTarget: nextTarget });
      }, 8000);
    }
    return false;
  }

  if (type === "recording.delete_progress") {
    const recordingId = str(frame.recording_id);
    if (!recordingId) return false;
    const total = num(frame.total);
    const done = num(frame.done);
    const entry: DeleteProgress = {
      recording_id: recordingId,
      done,
      total,
      percent: Math.max(0, Math.min(100, num(frame.percent, total > 0 ? (done / total) * 100 : 0))),
      state: str(frame.state, "deleting"),
      error: typeof frame.error === "string" ? frame.error : null,
      at: Date.now(),
    };
    setProgress({
      deleteProgressByRecording: {
        ...progressState.deleteProgressByRecording,
        [recordingId]: entry,
      },
    });
    if (entry.state === "deleted") {
      safeSetTimeout(() => {
        const next = { ...progressState.deleteProgressByRecording };
        delete next[recordingId];
        setProgress({ deleteProgressByRecording: next });
      }, 5000);
    }
    return true;
  }

  return false;
}

function handleIncomingSnapshot(snapshot: {
  sessions: unknown[];
  deleting_recordings: unknown[];
}): void {
  // Skip invalidation on the initial boot snapshot so mount queries are not
  // immediately double-fetched; invalidate on subsequent reconnect snapshots
  // to resync any state missed while disconnected.
  if (hasReceivedSnapshot) {
    invalidateLiveQueries(["targets", "recordings-list", "overview", "worker-nodes"]);
  } else {
    hasReceivedSnapshot = true;
  }
  push({
    id: `sse_snapshot_${Date.now()}`,
    at: new Date().toISOString(),
    type: "stream.snapshot",
    target: null,
    message: `snapshot · ${snapshot.sessions.length} sessions · ${snapshot.deleting_recordings.length} deleting`,
  });
}

function handleIncomingFrame(frame: Record<string, unknown>): void {
  if (frame.type === "hello") return;
  applyProgressFrame(frame);

  const qc = getGlobalQueryClient();
  const fType = String(frame.type || "");
  const fTargetId = typeof frame.target_id === "string" ? frame.target_id : null;
  const fRecordingId = typeof frame.recording_id === "string" ? frame.recording_id : null;
  const frameAt = typeof frame.at === "string" ? frame.at : undefined;

  if (fType === "target.went_live" || fType === "target.went_offline") {
    const isLive = fType === "target.went_live";
    if (fTargetId) {
      patchTargetLiveInCache(qc, fTargetId, isLive, frameAt);
    }
    invalidateLiveQueries(["overview-live", ...(fTargetId ? [`target:${fTargetId}`] : [])]);
  } else if (fType === "session.started") {
    if (fTargetId) {
      patchTargetLiveInCache(qc, fTargetId, true, frameAt);
    }
    invalidateLiveQueries(["overview-live", ...(fTargetId ? [`target:${fTargetId}`] : [])]);
  } else if (fType === "session.completed" || fType === "session.failed") {
    invalidateLiveQueries([
      "overview-live",
      "overview-recordings",
      "overview-storage",
      "recordings-list",
      ...(fTargetId ? [`target:${fTargetId}`] : []),
    ]);
  } else if (fType === "recording.completed" || fType === "recording.finished") {
    invalidateLiveQueries([
      "recordings-list",
      "overview-recordings",
      "overview-storage",
      ...(fRecordingId ? [`recording:${fRecordingId}`] : []),
      ...(fTargetId ? [`target:${fTargetId}`] : []),
    ]);
  } else if (fType === "recording.deleted") {
    if (fRecordingId) {
      removeRecordingsFromCache(qc, [fRecordingId]);
    }
    invalidateLiveQueries([
      "overview-recordings",
      "overview-storage",
      ...(fRecordingId ? [`recording:${fRecordingId}`] : []),
    ]);
    scheduleCalmReconcile(["recordings-list"]);
  } else if (fType === "recording.delete_progress" && fRecordingId) {
    const nextState = str(frame.state, "deleting");
    if (nextState === "deleted") {
      removeRecordingsFromCache(qc, [fRecordingId]);
      invalidateLiveQueries([
        "overview-recordings",
        "overview-storage",
        `recording:${fRecordingId}`,
      ]);
      scheduleCalmReconcile(["recordings-list"]);
    } else {
      patchRecordingInCache(qc, fRecordingId, {
        state: nextState,
        delete_progress_done: num(frame.done),
        delete_progress_total: num(frame.total),
        delete_error: typeof frame.error === "string" ? frame.error : null,
      });
      if (nextState === "active") {
        invalidateLiveQueries([`recording:${fRecordingId}`]);
      }
    }
  }

  const liveUpdate =
    fType === "target.went_live" ? true : fType === "target.went_offline" ? false : undefined;

  if (feedState.paused) {
    if (
      fTargetId &&
      liveUpdate !== undefined &&
      feedState.liveOverrides[fTargetId] !== liveUpdate
    ) {
      setFeed({
        liveOverrides: { ...feedState.liveOverrides, [fTargetId]: liveUpdate },
      });
    }
    return;
  }
  const event = frameToEvent(frame);
  push(event, liveUpdate);
}

function openLeaderEventStream(): void {
  if (!activeStream || closeStream) return;
  isLeaderTab = true;
  closeStream = openEventStream({
    scope: "all",
    onOpen: () => {
      setFeed({ status: "open", error: null });
      broadcastSse({ kind: "open" });
    },
    onSnapshot: (snapshot) => {
      handleIncomingSnapshot(snapshot);
      broadcastSse({ kind: "snapshot", snapshot });
    },
    onFrame: (frame) => {
      handleIncomingFrame(frame);
      if (frame.type !== "hello") {
        broadcastSse({ kind: "frame", frame });
      }
    },
    onError: (info) => {
      setFeed({
        status: "error",
        error: info.hint ? `${info.message} ${info.hint}` : info.message,
      });
      broadcastSse({ kind: "error", message: info.message, hint: info.hint });
    },
  });

  if (!closeStream) {
    isLeaderTab = false;
    activeStream = false;
    setFeed({ status: "disabled" });
  }
}

async function start() {
  if (typeof window === "undefined") return;
  if (!hasAnyAuthCredential()) {
    teardown();
    setFeed({ status: "disabled", error: null });
    return;
  }
  if (activeStream) return;

  teardown();
  activeStream = true;
  setFeed({ events: [], status: "connecting", error: null });

  const qc = getGlobalQueryClient();
  const cached =
    qc?.getQueryData<TargetOut[]>(qk.targets("all")) ?? qc?.getQueryData<TargetOut[]>(qk.targets());
  if (cached && cached.length > 0) {
    knownTargets = cached;
  } else if (qc) {
    void qc
      .ensureQueryData({
        queryKey: qk.targets(),
        queryFn: () => targetsRepository.list(),
        staleTime: 30_000,
      })
      .then((res) => {
        knownTargets = res;
      })
      .catch(() => {
        knownTargets = [];
      });
  } else {
    void targetsRepository
      .list()
      .then((res) => {
        knownTargets = res;
      })
      .catch(() => {
        knownTargets = [];
      });
  }

  const supportsMultiplex =
    typeof BroadcastChannel !== "undefined" &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.locks?.request);

  if (!supportsMultiplex) {
    openLeaderEventStream();
    return;
  }

  const channel = new BroadcastChannel(SSE_CHANNEL_NAME);
  sseChannel = channel;
  channel.onmessage = (ev: MessageEvent<SseBroadcastMessage>) => {
    if (!activeStream || isLeaderTab) return;
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "open") {
      setFeed({ status: "open", error: null });
    } else if (msg.kind === "snapshot") {
      setFeed({ status: "open", error: null });
      handleIncomingSnapshot(msg.snapshot);
    } else if (msg.kind === "frame") {
      if (feedState.status !== "open") {
        setFeed({ status: "open", error: null });
      }
      handleIncomingFrame(msg.frame);
    } else if (msg.kind === "error") {
      setFeed({
        status: "error",
        error: msg.hint ? `${msg.message} ${msg.hint}` : msg.message,
      });
    } else if (msg.kind === "leader_closed") {
      setFeed({ status: "connecting", error: null });
    }
  };

  const controller = new AbortController();
  leaderAbortController = controller;
  void navigator.locks
    .request(SSE_LOCK_NAME, { signal: controller.signal }, async () => {
      if (!activeStream || controller.signal.aborted) return;
      openLeaderEventStream();
      await new Promise<void>((resolve) => {
        releaseLeaderLock = resolve;
      });
    })
    .catch(() => {
      /* AbortError on teardown or unsupported lock signal; ignore if inactive */
      if (activeStream && !controller.signal.aborted && !closeStream) {
        openLeaderEventStream();
      }
    });
}

/**
 * Ensures the global SSE connection stays open for the authenticated workspace
 * without subscribing callers to the live event feed array.
 */
export function useEnsureLiveEvents(enabled = true): void {
  const hasAuth = useSyncExternalStore(
    subscribeAuthChange,
    hasAnyAuthCredential,
    hasAnyAuthCredential,
  );
  useEffect(() => {
    if (!enabled) return;
    activeConsumers += 1;
    if (teardownTimer !== null) {
      window.clearTimeout(teardownTimer);
      teardownTimer = null;
    }
    void start();
    return () => {
      activeConsumers = Math.max(0, activeConsumers - 1);
      if (activeConsumers === 0 && typeof window !== "undefined") {
        teardownTimer = window.setTimeout(() => {
          teardownTimer = null;
          if (activeConsumers === 0) {
            teardown();
            setFeed({ status: "disabled", error: null });
          }
        }, 300);
      }
    };
  }, [enabled, hasAuth]);
}

export function useLiveOverrides(): Record<string, boolean> {
  return useSyncExternalStore(subscribeFeed, getLiveOverridesSnapshot, getLiveOverridesSnapshot);
}

export function useLiveEvents() {
  const snap = useSyncExternalStore(subscribeFeed, getFeedSnapshot, getFeedSnapshot);
  useEnsureLiveEvents(true);

  return {
    events: snap.events,
    paused: snap.paused,
    liveOverrides: snap.liveOverrides,
    status: snap.status,
    error: snap.error,
    togglePaused,
    clear: clearEvents,
  };
}

export function useUploadProgress(targetId: string | null | undefined): UploadProgress | null {
  const getSlice = useCallback(
    () => (targetId ? (progressState.uploadProgressByTarget[targetId] ?? null) : null),
    [targetId],
  );
  return useSyncExternalStore(subscribeProgress, getSlice, getSlice);
}

export function useDeleteProgress(recordingId: string | null | undefined): DeleteProgress | null {
  const getSlice = useCallback(
    () => (recordingId ? (progressState.deleteProgressByRecording[recordingId] ?? null) : null),
    [recordingId],
  );
  return useSyncExternalStore(subscribeProgress, getSlice, getSlice);
}

export function useDeleteProgressMap(): Record<string, DeleteProgress> {
  return useSyncExternalStore(
    subscribeProgress,
    getDeleteProgressMapSnapshot,
    getDeleteProgressMapSnapshot,
  );
}

export function useIsLive(t: { id: string; is_live: boolean }) {
  const { id, is_live } = t;
  const getSlice = useCallback(() => feedState.liveOverrides[id] ?? is_live, [id, is_live]);
  return useSyncExternalStore(subscribeFeed, getSlice, getSlice);
}
