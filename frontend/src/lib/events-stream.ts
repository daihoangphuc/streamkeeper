/**
 * SSE client for `GET /api/v1/events/stream` (backend doc §5).
 *
 * Contract notes from the doc:
 * - Auth is passed as a `token` query param, NOT an Authorization header,
 *   because EventSource cannot set headers.
 * - Frames are `data: <JSON>\n\n` with no `event:` field, so everything arrives
 *   on the default "message" handler and the payload must be discriminated by
 *   its own shape.
 * - The first frame is a snapshot: `{"sessions": [], "deleting_recordings": []}`.
 */

import { apiUrl, isApiBaseUrlConfigured } from "@/lib/api-client";
import { getApiKey } from "@/lib/api-key-store";

export type StreamSnapshot = {
  sessions: unknown[];
  deleting_recordings: unknown[];
};

export type StreamFrame = Record<string, unknown>;

export type EventStreamHandlers = {
  onSnapshot?: (snapshot: StreamSnapshot) => void;
  onFrame?: (frame: StreamFrame) => void;
  onOpen?: () => void;
  onError?: (info: { message: string; hint?: string }) => void;
};

export type EventStreamStatus = "disabled" | "connecting" | "open" | "error";

function isSnapshot(payload: unknown): payload is StreamSnapshot {
  return (
    !!payload &&
    typeof payload === "object" &&
    Array.isArray((payload as StreamSnapshot).sessions) &&
    Array.isArray((payload as StreamSnapshot).deleting_recordings)
  );
}

/**
 * Opens the stream. Returns a close function, or null when the stream cannot be
 * opened (no browser, no base URL, or no API key yet).
 */
export function openEventStream(handlers: EventStreamHandlers): (() => void) | null {
  if (typeof window === "undefined" || typeof EventSource === "undefined") return null;
  if (!isApiBaseUrlConfigured()) {
    handlers.onError?.({
      message: "Chưa cấu hình VITE_API_BASE_URL nên không mở được event stream.",
      hint: "Tạo .env từ .env.example rồi khởi động lại dev server.",
    });
    return null;
  }

  const token = getApiKey();
  if (!token) {
    handlers.onError?.({
      message: "Chưa có API key nên không mở được event stream.",
      hint: "Nhập key ở màn Settings.",
    });
    return null;
  }

  const source = new EventSource(apiUrl("/api/v1/events/stream", { token }));

  source.onopen = () => handlers.onOpen?.();

  source.onmessage = (event: MessageEvent<string>) => {
    let payload: unknown;
    try {
      payload = JSON.parse(event.data);
    } catch {
      // The backend only ever sends JSON frames; ignore anything else.
      return;
    }
    if (isSnapshot(payload)) {
      handlers.onSnapshot?.(payload);
      return;
    }
    if (payload && typeof payload === "object") {
      handlers.onFrame?.(payload as StreamFrame);
    }
  };

  source.onerror = () => {
    // EventSource retries on its own; surface the state without tearing down.
    handlers.onError?.({
      message: "Mất kết nối tới event stream.",
      hint: "Kiểm tra backend có đang chạy và token còn hợp lệ không.",
    });
  };

  return () => source.close();
}
