import { useEffect, useSyncExternalStore } from "react";
import { targetsRepository } from "@/lib/repositories";
import { isMockEnabled, mockConfigStore } from "@/lib/mock/mock-config";
import { openEventStream, type EventStreamStatus } from "@/lib/events-stream";
import type { TargetOut } from "@/lib/api-types";

/**
 * Activity feed.
 *
 * Two sources, chosen at runtime:
 * - mock on  -> a synthetic feed built from targets loaded via the repository,
 *   so the panel has something to show before the backend exists.
 * - mock off -> the real SSE stream `GET /api/v1/events/stream` (doc §5).
 *
 * The UI treats both identically; `simulated` says which one is live so the
 * panel can label fake activity honestly.
 */

export type LiveEvent = {
  id: string;
  at: string;
  type: string;
  target: { id: string; username: string; platform: string } | null;
  message: string;
};

type State = {
  events: LiveEvent[];
  liveOverrides: Record<string, boolean>;
  paused: boolean;
  simulated: boolean;
  status: EventStreamStatus;
  error: string | null;
};

let state: State = {
  events: [],
  liveOverrides: {},
  paused: false,
  simulated: true,
  status: "connecting",
  error: null,
};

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

const EVENT_TYPES = [
  "target.went_live",
  "recording.started",
  "recording.completed",
  "session.heartbeat",
  "webhook.delivered",
] as const;

const MESSAGES: Record<string, string[]> = {
  "target.went_live": ["went live", "stream detected — session queued"],
  "recording.started": ["recording started at source", "recording started at 1080p"],
  "recording.completed": ["session archived", "muxed and uploaded"],
  "recording.failed": ["upstream refused after 3 retries"],
  "session.heartbeat": ["heartbeat ok", "heartbeat ok · 24m elapsed"],
  "webhook.delivered": ["webhook → 200 in 118ms", "webhook → 200 in 214ms"],
};

const pick = <T>(arr: readonly T[]): T => arr[Math.floor(Math.random() * arr.length)];

let counter = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let closeStream: (() => void) | null = null;
let knownTargets: TargetOut[] = [];
let currentMode: "mock" | "live" | null = null;

function push(event: LiveEvent, live?: boolean) {
  const overrides = { ...state.liveOverrides };
  if (event.target) {
    if (live === true) overrides[event.target.id] = true;
    if (live === false) overrides[event.target.id] = false;
  }
  set({ events: [event, ...state.events].slice(0, 60), liveOverrides: overrides });
}

function tick() {
  if (state.paused || knownTargets.length === 0) return;
  const target = pick(knownTargets);
  const type = pick(EVENT_TYPES);
  push(
    {
      id: `sim_${Date.now()}_${++counter}`,
      at: new Date().toISOString(),
      type,
      target: { id: target.id, username: target.username, platform: target.platform },
      message: pick(MESSAGES[type] ?? [type]),
    },
    type === "target.went_live" ? true : type === "recording.completed" ? false : undefined,
  );
}

/** Maps a raw SSE frame onto the feed's shape without inventing fields. */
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

function teardown() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (closeStream) {
    closeStream();
    closeStream = null;
  }
}

async function start() {
  if (typeof window === "undefined") return;
  const mode: "mock" | "live" = isMockEnabled() ? "mock" : "live";
  if (mode === currentMode) return;

  teardown();
  currentMode = mode;
  set({ events: [], simulated: mode === "mock", status: "connecting", error: null });

  try {
    knownTargets = await targetsRepository.list();
  } catch {
    knownTargets = [];
  }

  if (mode === "mock") {
    set({ status: "open", error: null });
    timer = setInterval(tick, 3200);
    return;
  }

  closeStream = openEventStream({
    onOpen: () => set({ status: "open", error: null }),
    onSnapshot: (snapshot) =>
      push({
        id: `sse_snapshot_${Date.now()}`,
        at: new Date().toISOString(),
        type: "stream.snapshot",
        target: null,
        message: `snapshot · ${snapshot.sessions.length} sessions · ${snapshot.deleting_recordings.length} deleting`,
      }),
    onFrame: (frame) => {
      if (state.paused) return;
      const event = frameToEvent(frame);
      const live =
        event.type === "target.went_live"
          ? true
          : event.type.endsWith("completed")
            ? false
            : undefined;
      push(event, live);
    },
    onError: (info) =>
      set({ status: "error", error: info.hint ? `${info.message} ${info.hint}` : info.message }),
  });

  if (!closeStream) set({ status: "disabled" });
}

export function useLiveEvents() {
  const snap = useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
  // Restart when the mock switch flips so the feed follows the active transport.
  const mock = useSyncExternalStore(
    mockConfigStore.subscribe,
    mockConfigStore.getSnapshot,
    mockConfigStore.getServerSnapshot,
  );

  useEffect(() => {
    void start();
  }, [mock.enabled]);

  return {
    events: snap.events,
    paused: snap.paused,
    liveOverrides: snap.liveOverrides,
    simulated: snap.simulated,
    status: snap.status,
    error: snap.error,
    togglePaused: () => set({ paused: !state.paused }),
    clear: () => set({ events: [] }),
  };
}

/** Applies any live override on top of the target's own `is_live` flag. */
export function useIsLive(t: { id: string; is_live: boolean }) {
  const snap = useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
  return snap.liveOverrides[t.id] ?? t.is_live;
}
