import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { TargetOut } from "@/lib/api-types";
import { targetsRepository } from "@/lib/repositories";
import { isMockEnabled, mockConfigStore } from "@/lib/mock/mock-config";
import { openEventStream, type EventStreamStatus } from "@/lib/events-stream";
import { hasAnyAuthCredential, subscribeAuthChange } from "@/lib/auth-token";
import { getGlobalQueryClient, invalidateLiveQueries, qk } from "@/lib/queries";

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

/**
 * Tien trinh upload len Telegram cua mot session (frame `session.upload_progress`).
 * Backend van luon phat frame nay; truoc day FE chi nem no vao feed hoat dong
 * roi bo qua, nen sau khi bam Stop man hinh dung yen.
 */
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

/** Tien trinh xoa mot recording (frame `recording.delete_progress`). */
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
  simulated: boolean;
  status: EventStreamStatus;
  error: string | null;
  uploadProgressByTarget: Record<string, UploadProgress>;
  uploadProgressBySession: Record<string, UploadProgress>;
  deleteProgressByRecording: Record<string, DeleteProgress>;
};

let state: State = {
  events: [],
  liveOverrides: {},
  paused: false,
  simulated: isMockEnabled(),
  status: "connecting",
  error: null,
  uploadProgressByTarget: {},
  uploadProgressBySession: {},
  deleteProgressByRecording: {},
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

const num = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);

const pendingTimeouts = new Set<number>();

function safeSetTimeout(fn: () => void, ms: number): number {
  const id = window.setTimeout(() => {
    pendingTimeouts.delete(id);
    fn();
  }, ms);
  pendingTimeouts.add(id);
  return id;
}

/**
 * Bat cac frame tien trinh va ghi vao store rieng.
 *
 * Tra ve true neu frame da duoc xu ly nhu mot cap nhat tien trinh (van cho
 * chay tiep vao feed de nguoi dung thay dong lich su).
 */
function applyProgressFrame(frame: Record<string, unknown>): boolean {
  const type = str(frame.type);

  if (type === "session.upload_progress") {
    // phase="recording" la tien trinh ghi hinh (ffmpeg dang chay), KHONG phai
    // tien trinh upload — bo qua de khong hien thanh "recording 0% ETA —" sai
    // lech tren trang /targets. Chi xu ly khi phase la finalizing/uploading/etc.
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

  // Session ket thuc -> don thanh tien trinh sau vai giay de khong dinh mai tren UI.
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

function teardown() {
  for (const id of pendingTimeouts) {
    window.clearTimeout(id);
  }
  pendingTimeouts.clear();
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
  // Khi mat API key (logout, 401) phai DON stream cu: neu de no chay tiep thi
  // khi ticket het han, vong reconnect se goi /events/ticket không key -> 401
  // -> unauthorizedHandler force-reload chinh trang login dang mo. Sau khi
  // nguoi dung nhap key lai, useEffect chay lai (dep theo apiKey) va ket noi.
  const mode: "mock" | "live" | null = isMockEnabled() ? "mock" : "live";
  if (mode === "live" && !hasAnyAuthCredential()) {
    teardown();
    currentMode = null;
    set({ status: "disabled", simulated: false, error: null });
    return;
  }
  if (mode === currentMode) return;

  teardown();
  currentMode = mode;
  set({ events: [], simulated: mode === "mock", status: "connecting", error: null });

  const qc = getGlobalQueryClient();
  const cached = qc?.getQueryData<TargetOut[]>(qk.targets());
  if (cached && cached.length > 0) {
    knownTargets = cached;
  } else {
    // Lấy bất đồng bộ, không chặn luồng kết nối SSE
    void targetsRepository
      .list()
      .then((res) => {
        knownTargets = res;
      })
      .catch(() => {
        knownTargets = [];
      });
  }

  if (mode === "mock") {
    set({ status: "open", error: null });
    timer = setInterval(tick, 3200);
    return;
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
      // `hello` la frame mo dau backend gui ngay khi mo stream (events.py) chi de
      // day byte dau tien qua proxy; no khong phai mot hoat dong nao ca nen
      // khong dua vao feed.
      if (frame.type === "hello") return;
      // Tien trinh phai duoc cap nhat ke ca khi feed dang tam dung.
      applyProgressFrame(frame);

      // Chi invalidate query cache khi co thay doi trang thai thuc su
      // (tuyet doi khong invalidate tren progress frames vi tan suat cao gay nghen mang & lag UI).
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
          // Backend emits no dedicated "recording.deleted" event: a delete ends
          // with a terminal progress frame ("deleted", or "active" + error).
          // Refresh only then so the row leaves the "deleting" state without
          // invalidating on every high-frequency progress frame.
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
  const hasAuth = useSyncExternalStore(
    subscribeAuthChange,
    hasAnyAuthCredential,
    hasAnyAuthCredential,
  );
  useEffect(() => {
    void start();
  }, [mock.enabled, hasAuth]);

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

/**
 * Các hook dưới đây dùng slice-specific getSnapshot thay vì trả về cả `state`.
 *
 * useSyncExternalStore chỉ re-render khi giá trị getSnapshot đổi (Object.is).
 * Nếu trả cả `state` thì MỌI frame SSE (kể cả upload_progress của target khác
 * hay một event mới vào feed) đều làm re-render mọi component đang dùng hook —
 * mỗi hàng trong /targets gọi useIsLive + useUploadProgress nên một stream dài
 * phát progress 2s/lần là cả danh sách vẽ lại liên tục. Trả đúng slice (một
 * boolean, hoặc entry của đúng target/recording đó — entry giữ nguyên tham
 * chiếu khi các slice khác được cập nhật) thì hàng nào thay đổi hàng đó mới vẽ.
 */

/** Tien trinh upload dang chay cua mot target (null neu khong co). */
export function useUploadProgress(targetId: string | null | undefined): UploadProgress | null {
  const getSlice = useCallback(
    () => (targetId ? (state.uploadProgressByTarget[targetId] ?? null) : null),
    [targetId],
  );
  return useSyncExternalStore(subscribe, getSlice, getSlice);
}

/** Tien trinh xoa dang chay cua mot recording (null neu khong co). */
export function useDeleteProgress(recordingId: string | null | undefined): DeleteProgress | null {
  const getSlice = useCallback(
    () => (recordingId ? (state.deleteProgressByRecording[recordingId] ?? null) : null),
    [recordingId],
  );
  return useSyncExternalStore(subscribe, getSlice, getSlice);
}

/** Toan bo map tien trinh xoa — dung cho danh sach /recordings. */
export function useDeleteProgressMap(): Record<string, DeleteProgress> {
  const getSlice = useCallback(() => state.deleteProgressByRecording, []);
  return useSyncExternalStore(subscribe, getSlice, getSlice);
}

/** Applies any live override on top of the target's own `is_live` flag. */
export function useIsLive(t: { id: string; is_live: boolean }) {
  const { id, is_live } = t;
  const getSlice = useCallback(() => state.liveOverrides[id] ?? is_live, [id, is_live]);
  return useSyncExternalStore(subscribe, getSlice, getSlice);
}
