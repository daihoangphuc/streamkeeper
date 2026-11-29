/**
 * StreamKeeper console - Cloudflare Worker.
 *
 * - Static assets (dist/) duoc serve boi Cloudflare, SPA fallback index.html.
 * - Khi dung che do Worker Proxy (Custom Domain), /api/*, /media/* va health/docs
 *   duoc proxy streaming ve Pingora gateway tren VPS (qua Cloudflare Tunnel).
 * - Neu dung che do Workers Routes Bypass (khuyen nghi cho goi Free), cac route
 *   /api/* va /media/* duoc gan Worker = None tren Dashboard de di thang Tunnel,
 *   chi con static assets/SPA di qua Workers Assets (0 Worker invocation cho API/Media).
 *
 * Khong dat API key hay secret o day. FE gui Bearer trong header, Worker chi chuyen tiep.
 */
interface Env {
  // Toi thieu de khong can them @cloudflare/workers-types (wrangler tu bundle).
  ASSETS: { fetch(request: Request): Promise<Response> };
  ORIGIN_URL?: string;
}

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

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContextLike): Promise<Response> {
    const url = new URL(request.url);
    if (!PROXY_PATH.test(url.pathname)) {
      return env.ASSETS.fetch(request);
    }

    const rawOrigin = env.ORIGIN_URL?.trim();
    if (!rawOrigin) {
      return jsonError(503, "Worker ORIGIN_URL is not configured");
    }

    let origin: URL;
    try {
      origin = new URL(rawOrigin);
    } catch {
      return jsonError(503, "Worker ORIGIN_URL is not configured");
    }

    if (
      (origin.protocol !== "http:" && origin.protocol !== "https:") ||
      origin.hostname.toLowerCase() === "origin.example.com"
    ) {
      return jsonError(503, "Worker ORIGIN_URL is not configured");
    }

    if (origin.hostname.toLowerCase() === url.hostname.toLowerCase()) {
      return jsonError(508, "ORIGIN_URL must not match the frontend hostname");
    }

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

    const target = new URL(url.pathname + url.search, origin);
    const headers = new Headers(request.headers);
    for (const h of HOP_BY_HOP_HEADERS) {
      headers.delete(h);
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
      return upstream;
    } catch {
      return jsonError(502, "Upstream origin unreachable");
    }
  },
};
