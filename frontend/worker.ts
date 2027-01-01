/**
 * StreamKeeper console - Cloudflare Worker (Static SPA + Edge BFF).
 *
 * - Static assets (dist/) duoc serve boi Cloudflare, SPA fallback index.html.
 * - Cac route /bff/* quan ly session cookie HttpOnly (ma hoa AES-256-GCM)
 *   va Google OAuth 2.0 PKCE de trinh duyet khong giu token/API key.
 * - /api/* va health/docs di qua Worker de giai ma cookie -> gan Bearer token
 *   truoc khi proxy ve Pingora gateway tren VPS (qua Cloudflare Tunnel).
 * - /media/* dung signed URL (exp/sig), co the bypass thang bang Workers Routes
 *   hoac proxy + Edge Cache tai Worker.
 */
import {
  appendSafeFrameSrcToCsp,
  appendVastMediaSrcToCsp,
  getPublicAdsConfig,
  handleAdFrameRequest,
  handleAdsTxtRequest,
  handleSafeFrameHostLockdown,
  resolvePlayerAdsConfig,
  sanitizePublicOrigin,
} from "./worker-ads";
import { handleVastRequest } from "./worker-vast";
import {
  type AdsRevenueEnv,
  handleAdminAdRevenueRequest,
  verifyAdminCaller,
} from "./worker-ads-revenue";
import {
  type BffEnv,
  clearBffSessionOnUpstreamReject,
  handleBffRequest,
  prepareBffApiProxy,
  recordEdgeBan,
} from "./worker-bff";
import {
  type BillingQueueEnv,
  type BillingWebhookQueueMessage,
  type MessageBatch,
  consumeBillingWebhookBatch,
  handleEdgeBillingWebhook,
  matchBillingWebhookProvider,
} from "./worker-billing-queue";
import {
  type GeoEnv,
  checkEdgeGeoAccess,
  resolveGeoBypassSecret,
  signAdFrameBypassToken,
  signOriginGeoBypassToken,
  verifyAdFrameBypassToken,
} from "./worker-geo";
import {
  type R2AssetsEnv,
  extractCleanMediaKey,
  tryServeSignedR2Asset,
  verifySignedMediaAtEdge,
} from "./worker-r2";
import {
  type SeoEnv,
  enhancePublicSeoHtmlResponse,
  handleIndexNowKeyRequest,
  handleRobotsRequest,
  handleSitemapRequest,
  maybeRedirectCanonicalSeoPath,
  submitIndexNowBatch,
} from "./worker-seo";
import { type UptimeEnv, runEdgeUptimeCheck } from "./worker-uptime";

type WorkerEnv = AdsRevenueEnv & BillingQueueEnv & GeoEnv & UptimeEnv & R2AssetsEnv & SeoEnv;

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface ScheduledControllerLike {
  cron: string;
  scheduledTime: number;
}

const PROXY_PATH =
  /^\/(api\/|media\/|healthz$|readyz$|metrics$|openapi\.json$|docs(\/|$)|redoc(\/|$))/;

const IMMUTABLE_MEDIA_PATH =
  /^\/media\/(?:.+\.(?:ts|m4s|webp|jpg|jpeg|png)|.+\/init(?:_\d{5,8})?\.mp4)$/i;
const HLS_SEGMENT_MEDIA_PATH = /^\/media\/.+\.(?:ts|m4s)$/i;
const IMMUTABLE_EDGE_CACHE_TTL_SECONDS = 604_800;

function buildCanonicalImmutableMediaCacheKey(url: URL): Request {
  // Strip per-session capability params (exp, sig, p, r, m) ONLY after HMAC
  // verification at the Edge so renewed URLs and multiple viewers share one
  // immutable PoP cache entry for 7 days. Keep dl=1 distinct for attachment headers.
  const canonical = new URL(url.origin + url.pathname);
  const dl = url.searchParams.get("dl");
  if (dl === "1" || dl === "true") {
    canonical.searchParams.set("dl", "1");
  }
  return new Request(canonical.toString(), { method: "GET" });
}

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

function remainingSignedTtlSeconds(url: URL): number {
  const rawExp = url.searchParams.get("exp");
  if (!rawExp) return 0;
  const exp = Number(rawExp);
  if (!Number.isFinite(exp)) return 0;
  const remaining = Math.floor(exp) - Math.floor(Date.now() / 1000);
  return remaining > 0 ? Math.min(86400, remaining) : 0;
}

function buildEdgeCacheHeaders(source: Headers, ttlSeconds: number): Headers {
  const headers = new Headers(source);
  headers.delete("set-cookie");
  // Cloudflare Cache API refuses to store responses with `Cache-Control: private`.
  // Signed /media/* URLs are HMAC-authenticated capability URLs bucketed by exp,
  // so storing them at Cloudflare Edge strictly bounded by remaining exp TTL is safe.
  headers.set("Cache-Control", `public, max-age=${ttlSeconds}, immutable`);
  return headers;
}

function buildBrowserMediaHeaders(
  source: Headers,
  ttlSeconds: number,
  cacheStatus: "HIT" | "MISS",
): Headers {
  const headers = new Headers(source);
  headers.set("Cache-Control", `private, max-age=${ttlSeconds}, immutable`);
  headers.set("X-StreamKeeper-Edge-Cache", cacheStatus);
  return headers;
}

/**
 * Stream an upstream media response to the browser while feeding Cloudflare's
 * Edge Cache ONLY as long as the browser stays connected.
 *
 * Previously `ctx.waitUntil(edgeCache.put(key, upstream.clone()))` teed the
 * ReadableStream unconditionally: when the viewer scrubbed away and aborted
 * the browser request, the Worker kept draining the full multi-MB segment from
 * the 1 GB VPS (and then discarded it anyway because of `Cache-Control: private`).
 */
// Match HLS_MAX_SEGMENT_MB (18 MB + muxer headroom) while still protecting the
// Worker 128 MB RAM limit from oversized MP4 downloads (>=20 MB).
const MAX_EDGE_CACHE_BODY_BYTES = 19 * 1024 * 1024;

export function streamWithCancelAwareEdgeCache(
  upstream: Response,
  cacheKey: Request,
  ttlSeconds: number,
  edgeCache: Cache,
  ctx?: ExecutionContextLike,
  browserTtlSeconds: number = ttlSeconds,
): Response {
  const cacheHeaders = buildEdgeCacheHeaders(upstream.headers, ttlSeconds);
  const clientHeaders = buildBrowserMediaHeaders(upstream.headers, browserTtlSeconds, "MISS");

  // Workers automatically decodes compressed upstream bodies once we read
  // `upstream.body` (e.g. gzip .m3u8 manifests), but keeps the upstream
  // Content-Encoding/Content-Length headers describing the compressed wire
  // payload. Forwarding those stale headers would compare decoded bytes with
  // the compressed Content-Length (aborting every manifest as "truncated") and
  // would poison the edge cache with an encoding/length mismatch.
  const upstreamEncoding = (upstream.headers.get("content-encoding") || "").trim().toLowerCase();
  const bodyIsDecodedByRuntime = upstreamEncoding !== "" && upstreamEncoding !== "identity";
  if (bodyIsDecodedByRuntime) {
    cacheHeaders.delete("content-encoding");
    cacheHeaders.delete("content-length");
    clientHeaders.delete("content-encoding");
    clientHeaders.delete("content-length");
  }

  const rawLength = bodyIsDecodedByRuntime ? null : upstream.headers.get("content-length");
  const parsedLength = rawLength ? Number(rawLength) : Number.NaN;
  const expectedContentLength =
    Number.isFinite(parsedLength) && parsedLength > 0 ? Math.floor(parsedLength) : null;
  const isOriginCutThrough =
    upstream.headers.get("x-streamkeeper-media-source") === "origin-cut-through";
  if (
    (expectedContentLength !== null && expectedContentLength > MAX_EDGE_CACHE_BODY_BYTES) ||
    (isOriginCutThrough && expectedContentLength === null)
  ) {
    // Protect Worker 128 MB RAM limit AND never commit an unverified-length
    // cut-through stream into Cloudflare Edge Cache (prevents 7-day truncation poisoning).
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: clientHeaders,
    });
  }

  if (!upstream.body) {
    const putPromise = edgeCache
      .put(
        cacheKey,
        new Response(null, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: cacheHeaders,
        }),
      )
      .catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(putPromise);
    return new Response(null, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: clientHeaders,
    });
  }

  const reader = upstream.body.getReader();
  let cacheCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let cacheClosed = false;
  let clientAborted = false;
  let streamedBytes = 0;

  const closeCache = () => {
    if (cacheClosed || !cacheCtrl) return;
    cacheClosed = true;
    try {
      cacheCtrl.close();
    } catch {
      /* already closed */
    }
  };

  const failCache = (reason: unknown) => {
    if (cacheClosed || !cacheCtrl) return;
    cacheClosed = true;
    try {
      cacheCtrl.error(reason instanceof Error ? reason : new Error("edge cache stream aborted"));
    } catch {
      /* already errored or closed */
    }
  };

  const cacheStream = new ReadableStream<Uint8Array>({
    start(controller) {
      cacheCtrl = controller;
    },
    cancel() {
      cacheClosed = true;
    },
  });

  const putPromise = edgeCache
    .put(
      cacheKey,
      new Response(cacheStream, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: cacheHeaders,
      }),
    )
    .catch(() => {});
  if (ctx?.waitUntil) {
    ctx.waitUntil(putPromise);
  }

  const clientStream = new ReadableStream<Uint8Array>({
    async pull(clientCtrl) {
      if (clientAborted) return;
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (expectedContentLength !== null && streamedBytes !== expectedContentLength) {
            const truncErr = new Error(
              `truncated upstream media response (${streamedBytes}/${expectedContentLength} bytes)`,
            );
            failCache(truncErr);
            clientCtrl.error(truncErr);
            return;
          }
          closeCache();
          clientCtrl.close();
          return;
        }
        if (value) {
          streamedBytes += value.byteLength;
          clientCtrl.enqueue(value);
          if (!cacheClosed && cacheCtrl) {
            if (streamedBytes > MAX_EDGE_CACHE_BODY_BYTES) {
              failCache(new Error("edge cache body exceeded size limit"));
            } else if (cacheCtrl.desiredSize !== null && cacheCtrl.desiredSize < -16) {
              // Edge cache consumer stalled; drop cache copy instead of buffering in Worker RAM.
              failCache(new Error("edge cache backpressure overflow"));
            } else {
              try {
                cacheCtrl.enqueue(value);
              } catch {
                cacheClosed = true;
              }
            }
          }
        }
      } catch (err) {
        failCache(err);
        clientCtrl.error(err);
      }
    },
    async cancel(reason) {
      clientAborted = true;
      failCache(reason ?? new Error("client aborted media request"));
      try {
        await reader.cancel(reason);
      } catch {
        /* ignore upstream cancel errors */
      }
    },
  });

  return new Response(clientStream, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: clientHeaders,
  });
}

// Fail fast when the origin (VPS behind Cloudflare Tunnel) stalls before sending
// response headers. Without a deadline, every proxied /api/* request hangs until
// Cloudflare's ~100s edge timeout (524) while the SPA boot skeleton spins forever.
// The timer is cleared as soon as headers arrive, so SSE and HLS/media bodies keep
// streaming indefinitely after a fast TTFB.
const ORIGIN_TTFB_TIMEOUT_MS = 20_000;

async function fetchOriginWithTtfbTimeout(
  target: URL,
  init: RequestInit & { duplex?: "half"; cf?: Record<string, unknown> },
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ORIGIN_TTFB_TIMEOUT_MS);
  try {
    return await fetch(target, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function jsonError(status: number, detail: string): Response {
  return new Response(JSON.stringify({ detail }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    },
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
    const safeFrameOriginEarly = sanitizePublicOrigin(env.ADS_FRAME_ORIGIN);
    const isSafeFrameAdFrameRequest =
      Boolean(safeFrameOriginEarly && url.origin.toLowerCase() === safeFrameOriginEarly) &&
      url.pathname === "/bff/ad-frame";

    const geo = await checkEdgeGeoAccess(request, url, env);
    if (geo.response) {
      let allowSafeFrameWithToken = false;
      if (isSafeFrameAdFrameRequest) {
        const bypassSecret = resolveGeoBypassSecret(env);
        const gbToken = url.searchParams.get("gb");
        if (bypassSecret && gbToken) {
          allowSafeFrameWithToken = await verifyAdFrameBypassToken(bypassSecret, gbToken);
        }
      }
      if (!allowSafeFrameWithToken) {
        return geo.response;
      }
    }

    const originGeoBypassToken =
      geo.bypassed && env.MEDIA_SIGNING_SECRET?.trim()
        ? await signOriginGeoBypassToken(env.MEDIA_SIGNING_SECRET.trim())
        : null;

    const safeFrameLockdown = handleSafeFrameHostLockdown(request, url, env);
    if (safeFrameLockdown) {
      return safeFrameLockdown;
    }

    if (url.pathname === "/ads.txt" && (request.method === "GET" || request.method === "HEAD")) {
      const dynamicAdsTxt = handleAdsTxtRequest(request, env);
      if (dynamicAdsTxt) {
        return dynamicAdsTxt;
      }
      return env.ASSETS.fetch(request);
    }

    if (
      url.pathname === "/sitemap.xml" &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      return handleSitemapRequest(request, url);
    }

    if (url.pathname === "/robots.txt" && (request.method === "GET" || request.method === "HEAD")) {
      return handleRobotsRequest(request, url);
    }

    const indexNowKeyRes = handleIndexNowKeyRequest(request, url, env);
    if (indexNowKeyRes) {
      return indexNowKeyRes;
    }

    if (request.method === "GET" || request.method === "HEAD") {
      const canonicalRedirect = maybeRedirectCanonicalSeoPath(url);
      if (canonicalRedirect) {
        return canonicalRedirect;
      }
    }

    if (url.pathname === "/bff/ad-frame") {
      return handleAdFrameRequest(request, url, env);
    }

    if (url.pathname === "/bff/vast") {
      return handleVastRequest(request, url, env);
    }

    if (url.pathname === "/bff/admin/ad-revenue") {
      const resolved = resolveOrigin(env, url);
      return handleAdminAdRevenueRequest(
        request,
        url,
        env,
        resolved.origin ?? null,
        originGeoBypassToken,
      );
    }

    if (url.pathname === "/bff/admin/seo/indexnow") {
      if (request.method !== "POST") {
        return new Response(JSON.stringify({ detail: "Method Not Allowed" }), {
          status: 405,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Allow: "POST",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "no-referrer",
          },
        });
      }
      const resolved = resolveOrigin(env, url);
      const authError = await verifyAdminCaller(
        request,
        url,
        env,
        resolved.origin ?? null,
        originGeoBypassToken,
      );
      if (authError) {
        return authError;
      }
      const result = await submitIndexNowBatch(url, env);
      return new Response(JSON.stringify(result), {
        status: result.ok ? 200 : result.status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Referrer-Policy": "no-referrer",
        },
      });
    }

    const isBffRoute = url.pathname === "/bff" || url.pathname.startsWith("/bff/");

    if (isBffRoute) {
      const resolved = resolveOrigin(env, url);
      let publicAds = getPublicAdsConfig(env, geo.country);
      if (publicAds?.frameOrigin && geo.bypassed) {
        const bypassSecret = resolveGeoBypassSecret(env);
        if (bypassSecret) {
          publicAds = {
            ...publicAds,
            frameBypassToken: await signAdFrameBypassToken(bypassSecret),
          };
        }
      }
      return handleBffRequest(
        request,
        env,
        resolved.origin ?? null,
        originGeoBypassToken,
        publicAds,
      );
    }

    if (
      request.method === "POST" &&
      env.BILLING_WEBHOOK_QUEUE &&
      matchBillingWebhookProvider(url.pathname)
    ) {
      return handleEdgeBillingWebhook(request, url, env);
    }

    if (!PROXY_PATH.test(url.pathname)) {
      const rawAssetRes = await env.ASSETS.fetch(request);
      const assetRes = await enhancePublicSeoHtmlResponse(rawAssetRes, url, env);
      const safeFrameOrigin = sanitizePublicOrigin(env.ADS_FRAME_ORIGIN);
      const playerAdsCfg = resolvePlayerAdsConfig(env);
      const needsVastMediaCsp = Boolean(
        playerAdsCfg && (playerAdsCfg.hasVastPreroll || playerAdsCfg.hasVastMidroll),
      );
      const contentType = (assetRes.headers.get("content-type") || "").toLowerCase();
      const existingCsp = assetRes.headers.get("content-security-policy");
      if (contentType.includes("text/html") && existingCsp) {
        let updatedCsp = existingCsp;
        if (safeFrameOrigin && safeFrameOrigin !== url.origin.toLowerCase()) {
          updatedCsp = appendSafeFrameSrcToCsp(updatedCsp, safeFrameOrigin);
        }
        if (needsVastMediaCsp) {
          updatedCsp = appendVastMediaSrcToCsp(updatedCsp);
        }
        if (updatedCsp !== existingCsp) {
          const nextHeaders = new Headers(assetRes.headers);
          nextHeaders.set("Content-Security-Policy", updatedCsp);
          return new Response(assetRes.body, {
            status: assetRes.status,
            statusText: assetRes.statusText,
            headers: nextHeaders,
          });
        }
      }
      return assetRes;
    }

    const resolved = resolveOrigin(env, url);
    if (resolved.error) {
      return resolved.error;
    }
    const { origin } = resolved;

    const mediaEdgeTtl = remainingSignedTtlSeconds(url);
    const isSignedManifest =
      request.method === "GET" &&
      url.pathname.toLowerCase().endsWith(".m3u8") &&
      !request.headers.has("range") &&
      mediaEdgeTtl > 0;
    const isImmutableVodManifest =
      isSignedManifest &&
      (url.searchParams.get("vod") === "1" || url.searchParams.get("vod") === "true");
    const isBinaryImmutableMedia =
      request.method === "GET" &&
      IMMUTABLE_MEDIA_PATH.test(url.pathname) &&
      !request.headers.has("range") &&
      mediaEdgeTtl > 0;
    const cacheableImmutableMedia =
      isBinaryImmutableMedia ||
      (request.method === "GET" &&
        isImmutableVodManifest &&
        !request.headers.has("range") &&
        mediaEdgeTtl > 0);
    const edgeCacheLookupEligible = cacheableImmutableMedia || isSignedManifest;

    const edgeCache =
      typeof caches !== "undefined"
        ? (caches as unknown as { default?: Cache }).default
        : undefined;
    const mediaSecret = env.MEDIA_SIGNING_SECRET?.trim() || "";
    let edgeHmacVerified = false;
    let edgeStoreTtl = mediaEdgeTtl;
    let cacheKey: Request | null = null;

    if (isBinaryImmutableMedia && mediaSecret) {
      const cleanKey = extractCleanMediaKey(url.pathname);
      edgeHmacVerified = cleanKey
        ? await verifySignedMediaAtEdge(url, cleanKey, mediaSecret)
        : false;
      if (edgeHmacVerified) {
        cacheKey = buildCanonicalImmutableMediaCacheKey(url);
        edgeStoreTtl = IMMUTABLE_EDGE_CACHE_TTL_SECONDS;
      }
    } else if (edgeCacheLookupEligible) {
      cacheKey = new Request(url.toString(), { method: "GET" });
    }

    if (edgeCache && cacheKey) {
      try {
        const cached = await edgeCache.match(cacheKey);
        if (cached) {
          const cachedTtl = isSignedManifest ? Math.min(mediaEdgeTtl, 3600) : mediaEdgeTtl;
          return new Response(cached.body, {
            status: cached.status,
            statusText: cached.statusText,
            headers: buildBrowserMediaHeaders(cached.headers, cachedTtl, "HIT"),
          });
        }
      } catch {
        /* ignore Cloudflare Cache API read errors and fall through to origin */
      }
    }

    const r2Response = await tryServeSignedR2Asset(request, url, env, {
      alreadyVerified: edgeHmacVerified,
    });
    if (r2Response) {
      if (cacheableImmutableMedia && r2Response.status === 200 && edgeCache && cacheKey) {
        return streamWithCancelAwareEdgeCache(
          r2Response,
          cacheKey,
          edgeStoreTtl,
          edgeCache,
          ctx,
          mediaEdgeTtl,
        );
      }
      return r2Response;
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
    const dlQuery = url.searchParams.get("dl");
    if (
      request.method === "GET" &&
      !request.headers.has("range") &&
      HLS_SEGMENT_MEDIA_PATH.test(url.pathname) &&
      dlQuery !== "1" &&
      dlQuery !== "true"
    ) {
      headers.set("x-sk-progressive", "1");
    } else {
      headers.delete("x-sk-progressive");
    }

    // Pingora tin cf-connecting-ip / x-forwarded-for khi TRUST_PROXY_HEADERS=true.
    // Luon ghi de x-forwarded-for bang CF-Connecting-IP (khong noi existingXff)
    // va luon loai bo/ghi de cac header forwarding de client khong the gia mao.
    headers.delete("forwarded");
    headers.delete("true-client-ip");
    headers.delete("x-sk-geo-bypass");
    if (originGeoBypassToken) {
      headers.set("x-sk-geo-bypass", originGeoBypassToken);
    }
    // Origin geo middleware fails closed without a country assertion, and
    // Cloudflare does not guarantee the cf-ipcountry header reaches the
    // Worker (zone IP Geolocation setting). Forward the country the edge
    // geo check itself resolved (request.cf.country first), overwriting any
    // client-supplied value so it cannot be spoofed past the edge.
    if (geo.country) {
      headers.set("cf-ipcountry", geo.country);
    } else {
      headers.delete("cf-ipcountry");
    }
    headers.set("x-forwarded-host", url.host);
    headers.set("x-forwarded-proto", url.protocol === "https:" ? "https" : "http");
    const clientIp = request.headers.get("cf-connecting-ip")?.trim();
    if (clientIp) {
      headers.set("cf-connecting-ip", clientIp);
      headers.set("x-real-ip", clientIp);
      headers.set("x-forwarded-for", clientIp);
    } else {
      headers.delete("cf-connecting-ip");
      headers.delete("x-real-ip");
      headers.delete("x-forwarded-for");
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
    // Streaming cut-through responses are cached by streamWithCancelAwareEdgeCache()
    // via caches.default using the canonical key; avoid double-caching/buffering in fetch().

    try {
      // Tra thang upstream Response (zero-copy streaming cho SSE va HLS Range 206,
      // giu nguyen status/headers va toi uu CPU time 10ms cua goi Free).
      let upstream = await fetchOriginWithTtfbTimeout(target, init);
      const effectiveSetCookies = [...proxyAuth.setCookies];
      if (
        upstream.status === 401 &&
        upstream.headers.get("x-sk-clear-session") !== "1" &&
        proxyAuth.hadBffSession &&
        proxyAuth.googleRefreshToken
      ) {
        // Upstream rejected a Google ID token (e.g. slight clock drift or expired
        // token that missed proactive refresh). Force ONE silent refresh so the
        // user is never kicked to /login while their refresh_token is still valid.
        const refreshedAuth = await prepareBffApiProxy(request, url, env, {
          forceRefresh: true,
        });
        if (refreshedAuth.errorResponse) {
          return refreshedAuth.errorResponse;
        }
        if (refreshedAuth.setCookies.length > 0) {
          effectiveSetCookies.push(...refreshedAuth.setCookies);
        }
        const refreshedBearer = refreshedAuth.headers.get("authorization");
        if (refreshedBearer && (request.method === "GET" || request.method === "HEAD")) {
          const retryHeaders = new Headers(headers);
          retryHeaders.set("Authorization", refreshedBearer);
          const refreshedMeta = refreshedAuth.headers.get("x-sk-session-meta");
          if (refreshedMeta) {
            retryHeaders.set("X-SK-Session-Meta", refreshedMeta);
          }
          upstream = await fetchOriginWithTtfbTimeout(target, { ...init, headers: retryHeaders });
        }
      }

      if (
        upstream.status === 403 &&
        upstream.headers.get("x-sk-account-suspended") === "1" &&
        proxyAuth.sessionEmail
      ) {
        const banTask = recordEdgeBan(env, proxyAuth.sessionEmail);
        if (ctx?.waitUntil) ctx.waitUntil(banTask);
        else await banTask;
      }

      if (
        upstream.status === 401 &&
        upstream.headers.get("x-sk-clear-session") === "1" &&
        proxyAuth.hadBffSession
      ) {
        const clearCookies = await clearBffSessionOnUpstreamReject(
          request,
          url,
          env,
          proxyAuth,
          ctx,
        );
        const res = new Response(upstream.body, upstream);
        if (!res.headers.has("x-content-type-options")) {
          res.headers.set("X-Content-Type-Options", "nosniff");
        }
        for (const cookie of clearCookies) {
          res.headers.append("Set-Cookie", cookie);
        }
        res.headers.set("Cache-Control", "private, no-store");
        return res;
      }

      const isOriginVodManifest =
        isSignedManifest && upstream.headers.get("x-streamkeeper-vod") === "1";
      if (
        (cacheableImmutableMedia || isOriginVodManifest) &&
        upstream.status === 200 &&
        edgeCache &&
        cacheKey
      ) {
        const storeTtl = isOriginVodManifest ? Math.min(mediaEdgeTtl, 3600) : edgeStoreTtl;
        const browserTtl = isOriginVodManifest ? Math.min(mediaEdgeTtl, 3600) : mediaEdgeTtl;
        return streamWithCancelAwareEdgeCache(
          upstream,
          cacheKey,
          storeTtl,
          edgeCache,
          ctx,
          browserTtl,
        );
      }

      if (effectiveSetCookies.length > 0 || !upstream.headers.has("x-content-type-options")) {
        const res = new Response(upstream.body, upstream);
        if (!res.headers.has("x-content-type-options")) {
          res.headers.set("X-Content-Type-Options", "nosniff");
        }
        if (effectiveSetCookies.length > 0) {
          for (const cookie of effectiveSetCookies) {
            res.headers.append("Set-Cookie", cookie);
          }
          res.headers.set("Cache-Control", "private, no-store");
        }
        return res;
      }
      return upstream;
    } catch (err) {
      const errName = (err as { name?: string } | null)?.name ?? "";
      const timedOut = errName === "AbortError" || errName === "TimeoutError";
      console.error(
        JSON.stringify({
          component: "worker-proxy",
          event: timedOut ? "upstream_ttfb_timeout" : "upstream_unreachable",
          method: request.method,
          path: url.pathname,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return timedOut
        ? jsonError(504, "Origin did not respond within 20s (VPS/tunnel stalled)")
        : jsonError(502, "Upstream origin unreachable");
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

  async scheduled(
    _controller: ScheduledControllerLike,
    env: WorkerEnv,
    ctx?: ExecutionContextLike,
  ): Promise<void> {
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
    const task = runEdgeUptimeCheck(env, origin);
    if (ctx?.waitUntil) {
      ctx.waitUntil(task);
    }
    await task;
  },
};
