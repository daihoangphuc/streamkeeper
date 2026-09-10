/**
 * SSE client for `GET /api/v1/events/stream` (backend doc §5).
 *
 * Contract notes:
 * - Auth uses a short-lived HMAC ticket, NOT the raw API key. EventSource
 *   cannot set headers, so the old design put the long-lived API key in the
 *   URL where every proxy/CDN logs it. Now we first POST-free GET
 *   `/api/v1/events/ticket` with the normal Bearer header (via apiRequest),
 *   then open EventSource on the signed URL it returns (uid+exp+sig, TTL vài
 *   phút). A leaked ticket from proxy logs expires quickly and never is the
 *   master key.
 * - Frames are `data: <JSON>\n\n` with no `event:` field, so everything arrives
 *   on the default "message" handler and the payload must be discriminated by
 *   its own shape.
 * - The first frame is a snapshot: `{"sessions": [], "deleting_recordings": []}`.
 * - Reconnect: EventSource retries its own URL forever, but a signed ticket
 *   EXPIRES — retrying an expired ticket 401s eternally. So on error we close
 *   and re-mint a fresh ticket with capped exponential backoff instead.
 */

import { api, apiUrl, describeApiError, isApiBaseUrlConfigured } from "@/lib/api-client";
import { hasAnyAuthCredential } from "@/lib/auth-token";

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

/** Backoff cho vòng reconnect: 1s → 2s → 4s → ... trần 30s. */
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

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

  if (!hasAnyAuthCredential()) {
    handlers.onError?.({
      message: "Chưa xác thực nên không mở được event stream.",
      hint: "Đăng nhập để xem sự kiện trực tiếp.",
    });
    return null;
  }

  let closed = false;
  let source: EventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = RECONNECT_BASE_MS;

  const scheduleReconnect = (info: { message: string; hint?: string }) => {
    if (closed) return;
    handlers.onError?.(info);
    reconnectTimer = setTimeout(() => {
      void connect();
    }, backoffMs);
    backoffMs = Math.min(backoffMs * 2, RECONNECT_MAX_MS);
  };

  const attach = (es: EventSource) => {
    es.onopen = () => {
      // Kết nối khỏe: reset backoff cho các lần mất kết nối sau này.
      backoffMs = RECONNECT_BASE_MS;
      handlers.onOpen?.();
    };

    es.onmessage = (event: MessageEvent<string>) => {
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

    es.onerror = () => {
      // Không để EventSource tự retry trên URL đã ký: ticket sẽ hết hạn và
      // mọi lần thử sau đều 401. Đóng hẳn rồi mint ticket mới sau backoff.
      es.close();
      source = null;
      scheduleReconnect({
        message: "Mất kết nối tới event stream, đang thử lại…",
        hint: "Kiểm tra backend có đang chạy không.",
      });
    };
  };

  const connect = async () => {
    if (closed) return;
    try {
      // 401 ở đây (key sai/bị thu hồi) do api client xử lý: xóa key + chuyển
      // trang login, nên không cần logic riêng nào thêm.
      const res = await api.get<{ url: string }>("/api/v1/events/ticket");
      if (closed) return;
      source = new EventSource(apiUrl(res.data.url));
      attach(source);
    } catch (err) {
      const info = describeApiError(err);
      scheduleReconnect({ message: info.message, hint: info.hint });
    }
  };

  void connect();

  return () => {
    closed = true;
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    if (source !== null) source.close();
  };
}
