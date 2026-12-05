/**
 * Cloudflare Cron Trigger external uptime monitor for the StreamKeeper VPS origin.
 *
 * Runs every 5 minutes on Cloudflare's Edge network (`triggers.crons` in
 * wrangler.jsonc) — completely independent of the VPS itself. If the VPS loses
 * power, crashes, or `cloudflared` drops, Cloudflare detects the failure and
 * sends a deduplicated Telegram alert (plus a recovery notice once healthy).
 */

export interface UptimeEnv {
  ORIGIN_URL?: string;
  UPTIME_TELEGRAM_BOT_TOKEN?: string;
  UPTIME_TELEGRAM_CHAT_ID?: string;
  UPTIME_ALERT_COOLDOWN_SECONDS?: string;
  UPTIME_SERVICE_NAME?: string;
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
}

const DEFAULT_COOLDOWN_SEC = 900; // 15 minutes between repeat outage alerts
const PROBE_TIMEOUT_MS = 8_000;

let lastState: "unknown" | "up" | "down" = "unknown";
let lastDownAlertAtMs = 0;

export function resetUptimeMonitorState(): void {
  lastState = "unknown";
  lastDownAlertAtMs = 0;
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

  let alertSent = false;
  let alertKind: "down" | "recovered" | undefined;

  if (!healthy) {
    const shouldAlert =
      lastState !== "down" || lastDownAlertAtMs === 0 || nowMs - lastDownAlertAtMs >= cooldownMs;
    lastState = "down";
    console.error(
      JSON.stringify({
        component: "uptime",
        event: "origin_unhealthy",
        origin: origin.origin,
        healthzStatus: hz.status,
        readyzStatus: rz.status,
        reason,
        latencyMs,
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
        lastDownAlertAtMs = nowMs;
        alertKind = "down";
      }
    }
  } else {
    const wasDown = lastState === "down";
    lastState = "up";
    if (wasDown) {
      lastDownAlertAtMs = 0;
      console.log(
        JSON.stringify({
          component: "uptime",
          event: "origin_recovered",
          origin: origin.origin,
          latencyMs,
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

  return {
    checked: true,
    healthy,
    healthzStatus: hz.status,
    readyzStatus: rz.status,
    latencyMs,
    reason,
    alertSent,
    alertKind,
  };
}
