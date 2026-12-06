/**
 * Cloudflare Queues (Free tier: 10,000 ops/day, 24h retention) Edge buffer
 * for Polar.sh & payment webhooks.
 *
 * Flow:
 *  1. Producer (`handleEdgeBillingWebhook`): intercepts `POST /api/v1/billing/webhook/{provider}`
 *     at the Cloudflare Edge, verifies the Polar Standard Webhooks HMAC-SHA256 signature
 *     BEFORE enqueueing (preventing unauthenticated spam from burning Free-tier ops),
 *     enqueues the raw payload + original headers, and replies `200 OK` immediately.
 *  2. Consumer (`consumeBillingWebhookBatch`): relays each queued webhook to the VPS origin
 *     with `X-SK-Queue-Relay: 1` (and optional `X-SK-Queue-Relay-Secret`). If the VPS is
 *     restarting during deploy or returns 429/5xx, retries with exponential backoff up to
 *     `max_retries` before routing to `streamkeeper-billing-dlq`.
 *
 * Uses Web Crypto / Fetch / URL standard APIs only (runs on Cloudflare Workers and Node 22).
 */

export interface QueueBinding<T = unknown> {
  send(message: T, options?: { delaySeconds?: number }): Promise<void>;
}

export interface QueueMessage<T = unknown> {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: T;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface MessageBatch<T = unknown> {
  readonly queue: string;
  readonly messages: readonly QueueMessage<T>[];
}

export interface BillingWebhookQueueMessage {
  provider: string;
  rawBody: string;
  headers: Record<string, string>;
  receivedAt: number;
  traceId: string;
}

export interface BillingQueueEnv {
  BILLING_WEBHOOK_QUEUE?: QueueBinding<BillingWebhookQueueMessage>;
  POLAR_WEBHOOK_SECRET?: string;
  BILLING_WEBHOOK_SECRET?: string;
  BILLING_QUEUE_RELAY_SECRET?: string;
}

const MAX_WEBHOOK_BODY_BYTES = 65_536;
const EDGE_TIMESTAMP_TOLERANCE_SEC = 300;
const BAD_SIG_WINDOW_MS = 60_000;
const BAD_SIG_MAX_PER_IP = 60;
const BAD_SIG_MAX_TRACKED_IPS = 1024;
const badWebhookSigHits = new Map<string, number[]>();

export function resetBillingQueueRateLimits(): void {
  badWebhookSigHits.clear();
}

function getWebhookClientIp(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip")?.trim() ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

function checkBadSignatureThrottle(ip: string): number | null {
  const now = Date.now();
  const cutoff = now - BAD_SIG_WINDOW_MS;
  const hits = (badWebhookSigHits.get(ip) ?? []).filter((ts) => ts >= cutoff);
  if (hits.length === 0) {
    badWebhookSigHits.delete(ip);
    return null;
  }
  badWebhookSigHits.set(ip, hits);
  if (hits.length >= BAD_SIG_MAX_PER_IP) {
    return Math.max(1, Math.ceil((BAD_SIG_WINDOW_MS - (now - hits[0]!)) / 1000));
  }
  return null;
}

function recordBadSignatureHit(ip: string): void {
  const now = Date.now();
  const cutoff = now - BAD_SIG_WINDOW_MS;
  const hits = (badWebhookSigHits.get(ip) ?? []).filter((ts) => ts >= cutoff);
  hits.push(now);
  if (badWebhookSigHits.size >= BAD_SIG_MAX_TRACKED_IPS && !badWebhookSigHits.has(ip)) {
    const oldest = badWebhookSigHits.keys().next().value;
    if (oldest !== undefined) badWebhookSigHits.delete(oldest);
  }
  badWebhookSigHits.set(ip, hits);
}
const BILLING_WEBHOOK_RE = /^\/api\/v1\/billing\/webhook\/([a-z0-9_-]+)$/i;
const FORWARDED_WEBHOOK_HEADERS = [
  "content-type",
  "webhook-id",
  "webhook-timestamp",
  "webhook-signature",
  "authorization",
  "x-webhook-secret",
  "x-signature",
] as const;
const PERMANENT_CLIENT_ERROR_STATUSES = new Set([400, 401, 403, 404, 413, 422]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    },
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(raw: string): Uint8Array | null {
  try {
    const pad = "=".repeat((4 - (raw.length % 4)) % 4);
    const binary = atob(raw + pad);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function timingSafeEqualSecret(a: string, b: string): Promise<boolean> {
  // Hash both values to fixed 32-byte digests first so length differences never leak via timing.
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", textEncoder.encode(a) as BufferSource),
    crypto.subtle.digest("SHA-256", textEncoder.encode(b) as BufferSource),
  ]);
  const subtleWithTimingSafe = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: BufferSource, right: BufferSource) => boolean;
  };
  if (typeof subtleWithTimingSafe.timingSafeEqual === "function") {
    return subtleWithTimingSafe.timingSafeEqual(digestA, digestB);
  }
  const ba = new Uint8Array(digestA);
  const bb = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < ba.length; i += 1) {
    diff |= ba[i]! ^ bb[i]!;
  }
  return diff === 0;
}

/**
 * Stream the webhook request body with a hard byte ceiling so chunked requests
 * without Content-Length cannot exhaust the Worker's 128 MB memory limit.
 */
async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  if (!request.body) {
    const text = await request.text();
    return textEncoder.encode(text).byteLength > maxBytes ? null : text;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("payload_too_large").catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return textDecoder.decode(merged);
}

function candidateStandardWebhookKeys(secret: string): Uint8Array[] {
  const clean = secret.trim();
  if (!clean) return [];
  const keys: Uint8Array[] = [textEncoder.encode(clean)];
  for (const prefix of ["whsec_", "polar_whs_"] as const) {
    if (clean.startsWith(prefix)) {
      const remainder = clean.slice(prefix.length);
      if (remainder) {
        const decoded = base64ToBytes(remainder);
        if (decoded && decoded.length > 0) {
          keys.push(decoded);
        }
      }
      break;
    }
  }
  return keys;
}

async function hmacSha256Base64(keyBytes: Uint8Array, data: Uint8Array): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, data as BufferSource);
  return bytesToBase64(new Uint8Array(sig));
}

export function matchBillingWebhookProvider(pathname: string): string | null {
  const m = pathname.match(BILLING_WEBHOOK_RE);
  return m?.[1]?.toLowerCase() ?? null;
}

/**
 * Verify Polar.sh / Standard Webhooks HMAC-SHA256 signature at Cloudflare Edge.
 * Supports both Polar literal UTF-8 secrets (`polar_whs_...`) and Standard Webhooks
 * base64-decoded `whsec_...` secrets.
 */
export async function verifyPolarWebhookSignatureEdge(
  rawBody: string,
  headers: Headers,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ ok: boolean; reason?: string }> {
  const webhookId = (headers.get("webhook-id") ?? "").trim();
  const webhookTimestamp = (headers.get("webhook-timestamp") ?? "").trim();
  const webhookSignature = (headers.get("webhook-signature") ?? "").trim();

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    return {
      ok: false,
      reason:
        "Missing Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature)",
    };
  }

  const tsNum = Number(webhookTimestamp);
  if (!Number.isInteger(tsNum) || Math.abs(nowSec - tsNum) > EDGE_TIMESTAMP_TOLERANCE_SEC) {
    return { ok: false, reason: "Webhook timestamp outside replay tolerance" };
  }

  const keys = candidateStandardWebhookKeys(secret);
  if (keys.length === 0) {
    return { ok: false, reason: "Polar webhook secret is not configured" };
  }

  const signedBytes = textEncoder.encode(`${webhookId}.${webhookTimestamp}.${rawBody}`);
  const expectedSigs = await Promise.all(keys.map((k) => hmacSha256Base64(k, signedBytes)));

  for (const token of webhookSignature.split(/\s+/)) {
    const comma = token.indexOf(",");
    if (comma <= 0) continue;
    const version = token.slice(0, comma);
    const provided = token.slice(comma + 1).trim();
    if (version !== "v1" || !provided) continue;
    for (const expected of expectedSigs) {
      if (await timingSafeEqualSecret(provided, expected)) {
        return { ok: true };
      }
    }
  }

  return { ok: false, reason: "Invalid Polar webhook signature" };
}

function extractLegacySharedSecret(headers: Headers): string {
  const direct = (headers.get("x-webhook-secret") ?? "").trim();
  if (direct) return direct;
  const auth = (headers.get("authorization") ?? "").trim();
  const space = auth.indexOf(" ");
  if (space > 0) {
    const scheme = auth.slice(0, space).toLowerCase();
    if (scheme === "apikey" || scheme === "bearer") {
      return auth.slice(space + 1).trim();
    }
  }
  return "";
}

/**
 * Edge Producer: validates incoming webhook authenticity, enqueues into Cloudflare
 * Queues, and immediately acknowledges `200 OK` so payment providers never time out
 * or fail while the VPS origin restarts.
 */
export async function handleEdgeBillingWebhook(
  request: Request,
  url: URL,
  env: BillingQueueEnv,
): Promise<Response> {
  const provider = matchBillingWebhookProvider(url.pathname);
  if (!provider) {
    return jsonResponse(404, { detail: "Unknown billing webhook path" });
  }
  if (!env.BILLING_WEBHOOK_QUEUE) {
    return jsonResponse(503, { detail: "Billing webhook queue is not bound" });
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BODY_BYTES) {
    return jsonResponse(413, { detail: "Webhook payload too large" });
  }

  const rawBody = await readBoundedText(request, MAX_WEBHOOK_BODY_BYTES);
  if (rawBody === null) {
    return jsonResponse(413, { detail: "Webhook payload too large" });
  }

  const clientIp = getWebhookClientIp(request);
  const throttledRetry = checkBadSignatureThrottle(clientIp);
  if (throttledRetry !== null) {
    return new Response(
      JSON.stringify({
        detail: `Too many invalid webhook requests. Please retry after ${throttledRetry}s.`,
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Retry-After": String(throttledRetry),
          "X-RateLimit-Limit": String(BAD_SIG_MAX_PER_IP),
          "X-RateLimit-Remaining": "0",
        },
      },
    );
  }

  // Verify authenticity at the Edge BEFORE enqueueing so unauthenticated spam
  // cannot exhaust the 10,000 operations/day Cloudflare Queues Free quota.
  // Fail-closed: only allowlisted providers with a configured secret and valid
  // signature may enqueue into Cloudflare Queues.
  if (provider === "polar") {
    const polarSecret = (env.POLAR_WEBHOOK_SECRET ?? "").trim();
    if (!polarSecret) {
      return jsonResponse(503, { detail: "Polar webhook secret is not configured at Edge" });
    }
    const check = await verifyPolarWebhookSignatureEdge(rawBody, request.headers, polarSecret);
    if (!check.ok) {
      recordBadSignatureHit(clientIp);
      return jsonResponse(401, { detail: check.reason ?? "Invalid Polar webhook signature" });
    }
  } else if (provider === "vietqr" || provider === "sepay") {
    const sharedSecret = (env.BILLING_WEBHOOK_SECRET ?? "").trim();
    if (!sharedSecret) {
      return jsonResponse(503, { detail: "Billing webhook secret is not configured at Edge" });
    }
    const provided = extractLegacySharedSecret(request.headers);
    if (!provided || !(await timingSafeEqualSecret(provided, sharedSecret))) {
      recordBadSignatureHit(clientIp);
      return jsonResponse(401, { detail: "Invalid webhook secret" });
    }
  } else {
    recordBadSignatureHit(clientIp);
    return jsonResponse(404, { detail: "Unsupported billing webhook provider" });
  }

  const forwardedHeaders: Record<string, string> = {};
  for (const name of FORWARDED_WEBHOOK_HEADERS) {
    const val = request.headers.get(name);
    if (val) forwardedHeaders[name] = val;
  }
  if (!forwardedHeaders["content-type"]) {
    forwardedHeaders["content-type"] = "application/json";
  }

  let traceId: string;
  if (typeof crypto.randomUUID === "function") {
    traceId = crypto.randomUUID();
  } else {
    const rand = new Uint8Array(8);
    crypto.getRandomValues(rand);
    const hex = Array.from(rand, (b) => b.toString(16).padStart(2, "0")).join("");
    traceId = `${Date.now()}-${hex}`;
  }

  try {
    await env.BILLING_WEBHOOK_QUEUE.send({
      provider,
      rawBody,
      headers: forwardedHeaders,
      receivedAt: Date.now(),
      traceId,
    });
  } catch {
    return jsonResponse(503, { detail: "Failed to enqueue billing webhook" });
  }

  return jsonResponse(200, { ok: true, status: "queued", trace_id: traceId });
}

export function computeRetryDelaySeconds(attempts: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempts || 1));
  return Math.min(300, 15 * 2 ** (safeAttempt - 1));
}

/**
 * Edge Queue Consumer: reliably delivers buffered webhooks to the VPS origin,
 * retrying transient 429/5xx/network errors with exponential backoff until the
 * VPS finishes restarting (or moving to `streamkeeper-billing-dlq` after max_retries).
 */
export async function consumeBillingWebhookBatch(
  batch: MessageBatch<BillingWebhookQueueMessage>,
  env: BillingQueueEnv,
  origin: URL | null,
): Promise<void> {
  if (!origin) {
    for (const message of batch.messages) {
      message.retry({ delaySeconds: 60 });
    }
    return;
  }

  const relaySecret = (env.BILLING_QUEUE_RELAY_SECRET ?? "").trim();

  for (const message of batch.messages) {
    const payload = message.body;
    if (!payload || typeof payload.provider !== "string" || typeof payload.rawBody !== "string") {
      message.ack();
      continue;
    }

    const target = new URL(
      `/api/v1/billing/webhook/${encodeURIComponent(payload.provider)}`,
      origin,
    );
    const headers = new Headers();
    for (const [k, v] of Object.entries(payload.headers ?? {})) {
      if (v) headers.set(k, v);
    }
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    headers.set("x-sk-queue-relay", "1");
    headers.set("x-sk-queue-trace-id", payload.traceId || message.id);
    if (relaySecret) {
      headers.set("x-sk-queue-relay-secret", relaySecret);
    }

    try {
      const signal =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(15_000)
          : undefined;
      const res = await fetch(target.toString(), {
        method: "POST",
        headers,
        body: payload.rawBody,
        redirect: "manual",
        signal,
      });

      try {
        if (res.ok || PERMANENT_CLIENT_ERROR_STATUSES.has(res.status)) {
          message.ack();
        } else {
          message.retry({ delaySeconds: computeRetryDelaySeconds(message.attempts) });
        }
      } finally {
        await res.body?.cancel().catch(() => {});
      }
    } catch {
      message.retry({ delaySeconds: computeRetryDelaySeconds(message.attempts) });
    }
  }
}
