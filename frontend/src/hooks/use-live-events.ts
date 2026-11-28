import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { TargetOut } from "@/lib/api-types";
import { targetsRepository } from "@/lib/repositories";
import { openEventStream, type EventStreamStatus } from "@/lib/events-stream";
import { hasAnyAuthCredential, subscribeAuthChange } from "@/lib/auth-token";
import { qk } from "@/lib/queries";
import {
  getGlobalQueryClient,
  invalidateLiveQueries,
  registerCachePurger,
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

type State = {
  events: LiveEvent[];
  liveOverrides: Record<string, boolean>;
  paused: boolean;
  status: EventStreamStatus;
  error: string | null;
  uploadProgressByTarget: Record<string, UploadProgress>;
  uploadProgressBySession: Record<string, UploadProgress>;
  deleteProgressByRecording: Record<string, DeleteProgress>;
};

const INITIAL_STATE: State = {
  events: [],
  liveOverrides: {},
  paused: false,
  status: "connecting",
  error: null,
  uploadProgressByTarget: {},
  uploadProgressBySession: {},
  deleteProgressByRecording: {},
};

let state: State = { ...INITIAL_STATE };

const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
};
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};

let counter = 0;
let closeStream: (() => void) | null = null;
let knownTargets: TargetOut[] = [];
let activeStream = false;

const pendingTimeouts = new Set<number>();

function safeSetTimeout(fn: () => void, ms: number): number {
  const id = window.setTimeout(() => {
    pendingTimeouts.delete(id);
    fn();
  }, ms);
  pendingTimeouts.add(id);
  return id;
}

function teardown() {
  for (const id of pendingTimeouts) {
    window.clearTimeout(id);
  }
  pendingTimeouts.clear();
  if (closeStream) {
    closeStream();
    closeStream = null;
  }
  activeStream = false;
}

registerCachePurger(() => {
  teardown();
  knownTargets = [];
  counter = 0;
  set({
    ...INITIAL_STATE,
    status: "disabled",
  });
});

function push(event: LiveEvent, live?: boolean) {
  const overrides = { ...state.liveOverrides };
  if (event.target) {
    if (live === true) overrides[event.target.id] = true;
    if (live === false) overrides[event.target.id] = false;
  }
  set({ events: [event, ...state.events].slice(0, 60), liveOverrides: overrides });
}

function frameToEvent(frame: Record<string, unknown>): LiveEvent {
  const type = typeof frame.type === "string" ? frame.type : "event";
  const targetId = typeof frame.target_id === "string" ? frame.target_id : null;
  const known = targetId ? knownTargets.find((t) => t.id === targetId) : undefined;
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
    const bySession = { ...state.uploadProgressBySession, [sessionId]: entry };
    const byTarget = { ...state.uploadProgressByTarget };
    if (entry.target_id) byTarget[entry.target_id] = entry;
    set({ uploadProgressBySession: bySession, uploadProgressByTarget: byTarget });
    return true;
  }

  if (type === "session.completed" || type === "session.failed") {
    const sessionId = str(frame.session_id);
    const existing = sessionId ? state.uploadProgressBySession[sessionId] : undefined;
    if (existing) {
      const finished: UploadProgress = {
        ...existing,
        phase: type === "session.failed" ? "failed" : "done",
        percent: type === "session.failed" ? existing.percent : 100,
        eta_seconds: 0,
        at: Date.now(),
      };
      const bySession = { ...state.uploadProgressBySession, [sessionId]: finished };
      const byTarget = { ...state.uploadProgressByTarget };
      if (finished.target_id) byTarget[finished.target_id] = finished;
      set({ uploadProgressBySession: bySession, uploadProgressByTarget: byTarget });
      safeSetTimeout(() => {
        const nextSession = { ...state.uploadProgressBySession };
        delete nextSession[sessionId];
        const nextTarget = { ...state.uploadProgressByTarget };
        if (finished.target_id && nextTarget[finished.target_id]?.session_id === sessionId) {
          delete nextTarget[finished.target_id];
        }
        set({ uploadProgressBySession: nextSession, uploadProgressByTarget: nextTarget });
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
    set({
      deleteProgressByRecording: { ...state.deleteProgressByRecording, [recordingId]: entry },
    });
    if (entry.state === "deleted") {
      safeSetTimeout(() => {
        const next = { ...state.deleteProgressByRecording };
        delete next[recordingId];
        set({ deleteProgressByRecording: next });
      }, 5000);
    }
    return true;
  }

  return false;
}

async function start() {
  if (typeof window === "undefined") return;
  if (!hasAnyAuthCredential()) {
    teardown();
    set({ status: "disabled", error: null });
    return;
  }
  if (activeStream) return;

  teardown();
  activeStream = true;
  set({ events: [], status: "connecting", error: null });

  const qc = getGlobalQueryClient();
  const cached = qc?.getQueryData<TargetOut[]>(qk.targets());
  if (cached && cached.length > 0) {
    knownTargets = cached;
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

  closeStream = openEventStream({
    onOpen: () => set({ status: "open", error: null }),
    onSnapshot: (snapshot) => {
      invalidateLiveQueries();
      push({
        id: `sse_snapshot_${Date.now()}`,
        at: new Date().toISOString(),
        type: "stream.snapshot",
        target: null,
        message: `snapshot · ${snapshot.sessions.length} sessions · ${snapshot.deleting_recordings.length} deleting`,
      });
    },
    onFrame: (frame) => {
      if (frame.type === "hello") return;
      applyProgressFrame(frame);

      const fType = String(frame.type || "");
      if (fType === "target.went_live" || fType === "target.went_offline") {
        invalidateLiveQueries(["targets", "overview"]);
      } else if (fType.startsWith("session.")) {
        if (
          fType === "session.started" ||
          fType === "session.completed" ||
          fType === "session.failed"
        ) {
          invalidateLiveQueries(["targets", "overview", "recordings"]);
        }
      } else if (fType.startsWith("recording.")) {
        if (
          fType === "recording.completed" ||
          fType === "recording.deleted" ||
          fType === "recording.finished"
        ) {
          invalidateLiveQueries(["recordings", "overview"]);
        } else if (
          fType === "recording.delete_progress" &&
          (frame.state === "deleted" || frame.state === "active")
        ) {
          invalidateLiveQueries(["recordings", "overview"]);
        }
      }

      if (state.paused) return;
      const event = frameToEvent(frame);
      const live =
        event.type === "target.went_live"
          ? true
          : event.type === "target.went_offline"
            ? false
            : undefined;
      push(event, live);
    },
    onError: (info) =>
      set({ status: "error", error: info.hint ? `${info.message} ${info.hint}` : info.message }),
  });

  if (!closeStream) {
    activeStream = false;
    set({ status: "disabled" });
  }
}

export function useLiveEvents() {
  const snap = useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
  const hasAuth = useSyncExternalStore(
    subscribeAuthChange,
    hasAnyAuthCredential,
    hasAnyAuthCredential,
  );
  useEffect(() => {
    void start();
  }, [hasAuth]);

  return {
    events: snap.events,
    paused: snap.paused,
    liveOverrides: snap.liveOverrides,
    status: snap.status,
    error: snap.error,
    togglePaused: () => set({ paused: !state.paused }),
    clear: () => set({ events: [] }),
  };
}

export function useUploadProgress(targetId: string | null | undefined): UploadProgress | null {
  const getSlice = useCallback(
    () => (targetId ? (state.uploadProgressByTarget[targetId] ?? null) : null),
    [targetId],
  );
  return useSyncExternalStore(subscribe, getSlice, getSlice);
}

export function useDeleteProgress(recordingId: string | null | undefined): DeleteProgress | null {
  const getSlice = useCallback(
    () => (recordingId ? (state.deleteProgressByRecording[recordingId] ?? null) : null),
    [recordingId],
  );
  return useSyncExternalStore(subscribe, getSlice, getSlice);
}

export function useDeleteProgressMap(): Record<string, DeleteProgress> {
  const getSlice = useCallback(() => state.deleteProgressByRecording, []);
  return useSyncExternalStore(subscribe, getSlice, getSlice);
}

export function useIsLive(t: { id: string; is_live: boolean }) {
  const { id, is_live } = t;
  const getSlice = useCallback(() => state.liveOverrides[id] ?? is_live, [id, is_live]);
  return useSyncExternalStore(subscribe, getSlice, getSlice);
}
