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
  /**
   * Request the platform-wide stream. Backend only grants scope=all to
   * owner/admin accounts and safely falls back to scope=mine for members.
   */
  scope?: "mine" | "all";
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
      message: "VITE_API_BASE_URL is not configured; cannot open event stream.",
      hint: "Create .env from .env.example and restart the dev server.",
    });
    return null;
  }

  if (!hasAnyAuthCredential()) {
    handlers.onError?.({
      message: "Not authenticated; cannot open event stream.",
      hint: "Sign in to view live events.",
    });
    return null;
  }

  let closed = false;
  let source: EventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = RECONNECT_BASE_MS;
  let consecutiveTicketFailures = 0;

  const scheduleReconnect = (info: { message: string; hint?: string }, fatal = false) => {
    if (closed) return;
    // Clear timer cũ trước khi đặt mới: onerror bắn 2 lần nhanh sẽ tạo 2
    // timer -> 2 connect() -> 2 EventSource song song (duplicate stream).
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    handlers.onError?.(info);
    if (fatal) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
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
        message: "Lost connection to event stream, retrying…",
        hint: "Check that the backend is running.",
      });
    };
  };

  const connect = async () => {
    if (closed) return;
    // Đảm bảo chỉ 1 source sống tại một thời điểm.
    if (source !== null) {
      try {
        source.close();
      } catch {
        /* ignore */
      }
      source = null;
    }
    try {
      // 401 ở đây (key sai/bị thu hồi) do api client xử lý: xóa key + chuyển
      // trang login, nên không cần logic riêng nào thêm.
      const res = await api.get<{ url: string }>(
        "/api/v1/events/ticket",
        handlers.scope === "all" ? { query: { scope: "all" } } : undefined,
      );
      if (closed) return;
      consecutiveTicketFailures = 0;
      source = new EventSource(apiUrl(res.data.url));
      attach(source);
    } catch (err) {
      const info = describeApiError(err);
      const status = (err as { status?: number })?.status;
      if (status === 401 || status === 403) {
        consecutiveTicketFailures += 1;
        // Ticket 401 cố định (key bị revoke): retry vô hạn mỗi ≤30s chỉ spam.
        // Dừng sau 3 lần, yêu cầu re-login.
        if (consecutiveTicketFailures >= 3) {
          scheduleReconnect(
            { message: "Session expired, please sign in again.", hint: info.hint },
            true,
          );
          return;
        }
      }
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
