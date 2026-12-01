/**
 * StreamKeeper console - Cloudflare Worker (Static SPA + Edge BFF).
 *
 * - Static assets (dist/) duoc serve boi Cloudflare, SPA fallback index.html.
 * - Cac route /bff/* quan ly session cookie HttpOnly (ma hoa AES-256-GCM)
 *   va Auth0 OAuth 2.0 PKCE de trinh duyet khong giu token/API key.
 * - /api/* va health/docs di qua Worker de giai ma cookie -> gan Bearer token
 *   truoc khi proxy ve Pingora gateway tren VPS (qua Cloudflare Tunnel).
 * - /media/* dung signed URL (exp/sig), co the bypass thang bang Workers Routes
 *   hoac proxy + Edge Cache tai Worker.
 */
import { type BffEnv, handleBffRequest, prepareBffApiProxy } from "./worker-bff";
import {
  type BillingQueueEnv,
  type BillingWebhookQueueMessage,
  type MessageBatch,
  consumeBillingWebhookBatch,
  handleEdgeBillingWebhook,
  matchBillingWebhookProvider,
} from "./worker-billing-queue";

type WorkerEnv = BffEnv & BillingQueueEnv;

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

const PROXY_PATH =
  /^\/(api\/|media\/|healthz$|readyz$|metrics$|openapi\.json$|docs(\/|$)|redoc(\/|$))/;

const IMMUTABLE_MEDIA_PATH = /^\/media\/.+\.(ts|webp|jpg|jpeg|png)$/i;

const HOP_BY_HOP_HEADERS = [
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

function hasUnexpiredSignature(url: URL): boolean {
  const rawExp = url.searchParams.get("exp");
  if (!rawExp) return false;
  const exp = Number(rawExp);
  return Number.isFinite(exp) && exp > Math.floor(Date.now() / 1000);
}

function jsonError(status: number, detail: string): Response {
  return new Response(JSON.stringify({ detail }), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function resolveOrigin(
  env: BffEnv,
  url: URL,
): { origin: URL; error?: never } | { origin?: never; error: Response } {
  const rawOrigin = env.ORIGIN_URL?.trim();
  if (!rawOrigin) {
    return { error: jsonError(503, "Worker ORIGIN_URL is not configured") };
  }

  let origin: URL;
  try {
    origin = new URL(rawOrigin);
  } catch {
    return { error: jsonError(503, "Worker ORIGIN_URL is not configured") };
  }

  if (
    (origin.protocol !== "http:" && origin.protocol !== "https:") ||
    origin.hostname.toLowerCase() === "origin.example.com"
  ) {
    return { error: jsonError(503, "Worker ORIGIN_URL is not configured") };
  }

  if (origin.hostname.toLowerCase() === url.hostname.toLowerCase()) {
    return { error: jsonError(508, "ORIGIN_URL must not match the frontend hostname") };
  }

  return { origin };
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContextLike): Promise<Response> {
    const url = new URL(request.url);
    const isBffRoute = url.pathname === "/bff" || url.pathname.startsWith("/bff/");

    if (isBffRoute) {
      const resolved = resolveOrigin(env, url);
      return handleBffRequest(request, env, resolved.origin ?? null);
    }

    if (
      request.method === "POST" &&
      env.BILLING_WEBHOOK_QUEUE &&
      matchBillingWebhookProvider(url.pathname)
    ) {
      return handleEdgeBillingWebhook(request, url, env);
    }

    if (!PROXY_PATH.test(url.pathname)) {
      return env.ASSETS.fetch(request);
    }

    const resolved = resolveOrigin(env, url);
    if (resolved.error) {
      return resolved.error;
    }
    const { origin } = resolved;

    const cacheableImmutableMedia =
      request.method === "GET" &&
      IMMUTABLE_MEDIA_PATH.test(url.pathname) &&
      !request.headers.has("range") &&
      hasUnexpiredSignature(url);

    const edgeCache =
      typeof caches !== "undefined"
        ? (caches as unknown as { default?: Cache }).default
        : undefined;
    const cacheKey = cacheableImmutableMedia
      ? new Request(url.toString(), { method: "GET" })
      : null;

    if (edgeCache && cacheKey) {
      try {
        const cached = await edgeCache.match(cacheKey);
        if (cached) {
          const hit = new Response(cached.body, cached);
          hit.headers.set("X-StreamKeeper-Edge-Cache", "HIT");
          return hit;
        }
      } catch {
        /* ignore Cloudflare Cache API read errors and fall through to origin */
      }
    }

    const proxyAuth = await prepareBffApiProxy(request, url, env);
    if (proxyAuth.errorResponse) {
      return proxyAuth.errorResponse;
    }

    const target = new URL(url.pathname + url.search, origin);
    const headers = proxyAuth.headers;
    for (const h of HOP_BY_HOP_HEADERS) {
      headers.delete(h);
    }
    if (url.pathname.startsWith("/media/") && !headers.has("authorization")) {
      // Signed /media/* requests authenticate via query HMAC (exp/sig), never cookies.
      // Removing residual browser cookies allows Cloudflare Edge Cache & Tunnel reuse.
      headers.delete("cookie");
    }

    // Pingora tin cf-connecting-ip / x-forwarded-for khi TRUST_PROXY_HEADERS=true.
    // Trong same-zone subrequest toi Cloudflare Tunnel, Cloudflare edge tu dich
    // x-real-ip thanh CF-Connecting-IP gui ve origin.
    const clientIp = request.headers.get("cf-connecting-ip")?.trim();
    if (clientIp) {
      headers.set("cf-connecting-ip", clientIp);
      headers.set("x-real-ip", clientIp);
      const existingXff = headers.get("x-forwarded-for")?.trim();
      headers.set("x-forwarded-for", existingXff ? `${existingXff}, ${clientIp}` : clientIp);
    }

    const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
    const init: RequestInit & { duplex?: "half"; cf?: Record<string, unknown> } = {
      method: request.method,
      headers,
      redirect: "manual",
    };
    if (hasBody) {
      init.body = request.body;
      init.duplex = "half";
    }
    if (cacheableImmutableMedia) {
      init.cf = {
        cacheEverything: true,
        cacheTtlByStatus: { "200-299": 86400, "400-599": 0 },
      };
    }

    try {
      // Tra thang upstream Response (zero-copy streaming cho SSE va HLS Range 206,
      // giu nguyen status/headers va toi uu CPU time 10ms cua goi Free).
      const upstream = await fetch(target, init);
      if (cacheableImmutableMedia && upstream.status === 200 && edgeCache && cacheKey) {
        const putPromise = edgeCache.put(cacheKey, upstream.clone()).catch(() => {});
        if (ctx?.waitUntil) {
          ctx.waitUntil(putPromise);
        }
        const miss = new Response(upstream.body, upstream);
        miss.headers.set("X-StreamKeeper-Edge-Cache", "MISS");
        return miss;
      }

      if (proxyAuth.setCookies.length > 0) {
        const res = new Response(upstream.body, upstream);
        for (const cookie of proxyAuth.setCookies) {
          res.headers.append("Set-Cookie", cookie);
        }
        res.headers.set("Cache-Control", "private, no-store");
        return res;
      }
      return upstream;
    } catch {
      return jsonError(502, "Upstream origin unreachable");
    }
  },

  async queue(batch: MessageBatch<BillingWebhookQueueMessage>, env: WorkerEnv): Promise<void> {
    const rawOrigin = env.ORIGIN_URL?.trim();
    let origin: URL | null = null;
    if (rawOrigin) {
      try {
        const parsed = new URL(rawOrigin);
        if (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          parsed.hostname.toLowerCase() !== "origin.example.com"
        ) {
          origin = parsed;
        }
      } catch {
        origin = null;
      }
    }
    await consumeBillingWebhookBatch(batch, env, origin);
  },
};
