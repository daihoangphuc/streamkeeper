/**
 * Cloudflare Cron Trigger external uptime monitor for the StreamKeeper VPS origin.
 *
 * Runs every 5 minutes on Cloudflare's Edge network (`triggers.crons` in
 * wrangler.jsonc) — completely independent of the VPS itself. If the VPS loses
 * power, crashes, or `cloudflared` drops, Cloudflare detects the failure and
 * sends a deduplicated Telegram alert (plus a recovery notice once healthy).
 */

export interface EdgeKvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete?(key: string): Promise<void>;
}

export interface UptimeR2ObjectLike {
  body: ReadableStream<Uint8Array> | null;
  text?: () => Promise<string>;
}

export interface UptimeR2BucketLike {
  get(key: string, options?: unknown): Promise<UptimeR2ObjectLike | null>;
  put?(key: string, value: string, options?: unknown): Promise<unknown>;
}

export interface UptimeEnv {
  ORIGIN_URL?: string;
  UPTIME_TELEGRAM_BOT_TOKEN?: string;
  UPTIME_TELEGRAM_CHAT_ID?: string;
  UPTIME_ALERT_COOLDOWN_SECONDS?: string;
  UPTIME_SERVICE_NAME?: string;
  /** Optional Cloudflare Workers KV namespace for durable uptime state across isolates. */
  SK_EDGE_STATE?: EdgeKvNamespaceLike;
  /** Automatic fallback durable store (already bound in wrangler.jsonc) when KV is unset. */
  R2_ASSETS?: UptimeR2BucketLike;
}

export interface UptimeCheckResult {
  checked: boolean;
  healthy: boolean;
  healthzStatus: number | null;
  readyzStatus: number | null;
  latencyMs: number;
  reason?: string;
  alertSent: boolean;
  alertKind?: "down" | "recovered";
  stateStore?: "kv" | "r2" | "memory";
}

interface PersistedUptimeState {
  lastState: "unknown" | "up" | "down";
  lastDownAlertAtMs: number;
  updatedAtMs?: number;
}

const DEFAULT_COOLDOWN_SEC = 900; // 15 minutes between repeat outage alerts
const PROBE_TIMEOUT_MS = 8_000;
const UPTIME_KV_KEY = "uptime:origin";
const UPTIME_R2_KEY = "_state/uptime-origin.json";
const UPTIME_STATE_TTL_SEC = 30 * 86_400;

let lastState: "unknown" | "up" | "down" = "unknown";
let lastDownAlertAtMs = 0;

export function resetUptimeMonitorState(): void {
  lastState = "unknown";
  lastDownAlertAtMs = 0;
}

function parsePersistedState(raw: string | null): PersistedUptimeState | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedUptimeState>;
    const st = parsed?.lastState;
    if (st !== "up" && st !== "down" && st !== "unknown") return null;
    const ts = Number(parsed?.lastDownAlertAtMs ?? 0);
    return {
      lastState: st,
      lastDownAlertAtMs: Number.isFinite(ts) && ts >= 0 ? ts : 0,
      updatedAtMs:
        typeof parsed?.updatedAtMs === "number" && Number.isFinite(parsed.updatedAtMs)
          ? parsed.updatedAtMs
          : undefined,
    };
  } catch {
    return null;
  }
}

async function readR2Text(obj: UptimeR2ObjectLike): Promise<string | null> {
  if (typeof obj.text === "function") {
    return await obj.text();
  }
  if (!obj.body) return null;
  return await new Response(obj.body).text();
}

async function loadDurableUptimeState(
  env: UptimeEnv,
): Promise<{ state: PersistedUptimeState; store: "kv" | "r2" | "memory" }> {
  if (env.SK_EDGE_STATE) {
    try {
      const raw = await env.SK_EDGE_STATE.get(UPTIME_KV_KEY);
      const parsed = parsePersistedState(raw);
      if (parsed) {
        return { state: parsed, store: "kv" };
      }
      return {
        state: { lastState: "unknown", lastDownAlertAtMs: 0 },
        store: "kv",
      };
    } catch {
      /* fall through to R2 / memory */
    }
  }
  if (env.R2_ASSETS) {
    try {
      const obj = await env.R2_ASSETS.get(UPTIME_R2_KEY);
      if (obj) {
        const parsed = parsePersistedState(await readR2Text(obj));
        if (parsed) {
          return { state: parsed, store: "r2" };
        }
      }
      return {
        state: { lastState: "unknown", lastDownAlertAtMs: 0 },
        store: "r2",
      };
    } catch {
      /* fall through to memory */
    }
  }
  return {
    state: { lastState, lastDownAlertAtMs },
    store: "memory",
  };
}

async function saveDurableUptimeState(env: UptimeEnv, next: PersistedUptimeState): Promise<void> {
  lastState = next.lastState;
  lastDownAlertAtMs = next.lastDownAlertAtMs;
  const serialized = JSON.stringify(next);
  if (env.SK_EDGE_STATE) {
    try {
      await env.SK_EDGE_STATE.put(UPTIME_KV_KEY, serialized, {
        expirationTtl: UPTIME_STATE_TTL_SEC,
      });
      return;
    } catch {
      /* fall through to R2 best-effort */
    }
  }
  if (env.R2_ASSETS && typeof env.R2_ASSETS.put === "function") {
    try {
      await env.R2_ASSETS.put(UPTIME_R2_KEY, serialized, {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });
    } catch {
      /* best-effort persistence */
    }
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function resolveCooldownMs(raw?: string): number {
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 60 && parsed <= 86_400) {
    return Math.floor(parsed) * 1000;
  }
  return DEFAULT_COOLDOWN_SEC * 1000;
}

async function probeEndpoint(
  url: URL,
  expectedStatus: "ok" | "ready",
): Promise<{ ok: boolean; status: number | null; error?: string }> {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS) : null;
  try {
    const res = await fetch(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "StreamKeeper-Edge-Uptime/1.0",
      },
      redirect: "manual",
      signal: controller?.signal,
    });
    if (res.status !== 200) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    try {
      const body = (await res.json()) as { status?: unknown };
      if (body?.status === expectedStatus) {
        return { ok: true, status: 200 };
      }
      return {
        ok: false,
        status: 200,
        error: `unexpected status=${String(body?.status ?? "missing")}`,
      };
    } catch {
      return { ok: false, status: 200, error: "invalid JSON body" };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "network error";
    return { ok: false, status: null, error: message.slice(0, 160) };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function sendTelegramAlert(
  botToken: string,
  chatId: string,
  htmlMessage: string,
): Promise<boolean> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlMessage,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function runEdgeUptimeCheck(
  env: UptimeEnv,
  origin: URL | null,
  nowMs: number = Date.now(),
): Promise<UptimeCheckResult> {
  if (!origin) {
    console.warn(
      JSON.stringify({
        component: "uptime",
        event: "skipped",
        reason: "origin_not_configured",
      }),
    );
    return {
      checked: false,
      healthy: false,
      healthzStatus: null,
      readyzStatus: null,
      latencyMs: 0,
      reason: "origin_not_configured",
      alertSent: false,
    };
  }

  const probeStartedAt = Date.now();
  const [hz, rz] = await Promise.all([
    probeEndpoint(new URL("/healthz", origin), "ok"),
    probeEndpoint(new URL("/readyz", origin), "ready"),
  ]);
  const latencyMs = Math.max(0, Date.now() - probeStartedAt);
  const healthy = hz.ok && rz.ok;

  const reasonParts: string[] = [];
  if (!hz.ok) reasonParts.push(`/healthz: ${hz.error ?? "failed"}`);
  if (!rz.ok) reasonParts.push(`/readyz: ${rz.error ?? "failed"}`);
  const reason = reasonParts.length > 0 ? reasonParts.join("; ") : undefined;

  const botToken = env.UPTIME_TELEGRAM_BOT_TOKEN?.trim() || "";
  const chatId = env.UPTIME_TELEGRAM_CHAT_ID?.trim() || "";
  const canNotify = Boolean(botToken && chatId);
  const serviceName = env.UPTIME_SERVICE_NAME?.trim() || "StreamKeeper";
  const cooldownMs = resolveCooldownMs(env.UPTIME_ALERT_COOLDOWN_SECONDS);

  const loaded = await loadDurableUptimeState(env);
  const prevState = loaded.state.lastState;
  let currentDownAlertAtMs = loaded.state.lastDownAlertAtMs;
  let nextState: "unknown" | "up" | "down" = prevState;

  let alertSent = false;
  let alertKind: "down" | "recovered" | undefined;

  if (!healthy) {
    const shouldAlert =
      prevState !== "down" ||
      currentDownAlertAtMs === 0 ||
      nowMs - currentDownAlertAtMs >= cooldownMs;
    nextState = "down";
    console.error(
      JSON.stringify({
        component: "uptime",
        event: "origin_unhealthy",
        origin: origin.origin,
        healthzStatus: hz.status,
        readyzStatus: rz.status,
        reason,
        latencyMs,
        stateStore: loaded.store,
      }),
    );
    if (shouldAlert && canNotify) {
      const msg =
        `🔴 <b>${escapeHtml(serviceName)} Origin DOWN</b>\n\n` +
        `Origin: <code>${escapeHtml(origin.origin)}</code>\n` +
        `Reason: <code>${escapeHtml(reason ?? "probe failed")}</code>\n` +
        `Checked at: <code>${new Date(nowMs).toISOString()}</code>`;
      alertSent = await sendTelegramAlert(botToken, chatId, msg);
      if (alertSent) {
        currentDownAlertAtMs = nowMs;
        alertKind = "down";
      }
    }
  } else {
    const wasDown = prevState === "down";
    nextState = "up";
    if (wasDown) {
      currentDownAlertAtMs = 0;
      console.log(
        JSON.stringify({
          component: "uptime",
          event: "origin_recovered",
          origin: origin.origin,
          latencyMs,
          stateStore: loaded.store,
        }),
      );
      if (canNotify) {
        const msg =
          `🟢 <b>${escapeHtml(serviceName)} Origin RECOVERED</b>\n\n` +
          `Origin: <code>${escapeHtml(origin.origin)}</code>\n` +
          `Latency: <code>${latencyMs}ms</code>\n` +
          `Recovered at: <code>${new Date(nowMs).toISOString()}</code>`;
        alertSent = await sendTelegramAlert(botToken, chatId, msg);
        if (alertSent) {
          alertKind = "recovered";
        }
      }
    }
  }

  // Persist ONLY when state transitions or an alert was sent (avoids burning KV/R2 write quota
  // on healthy 5-minute ticks; transitions from unknown->up also write once to seed durability).
  if (nextState !== prevState || alertSent) {
    await saveDurableUptimeState(env, {
      lastState: nextState,
      lastDownAlertAtMs: currentDownAlertAtMs,
      updatedAtMs: nowMs,
    });
  } else {
    lastState = nextState;
    lastDownAlertAtMs = currentDownAlertAtMs;
  }

  return {
    checked: true,
    healthy,
    healthzStatus: hz.status,
    readyzStatus: rz.status,
    latencyMs,
    reason,
    alertSent,
    alertKind,
    stateStore: loaded.store,
  };
}
