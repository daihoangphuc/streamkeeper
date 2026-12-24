/**
 * StreamKeeper — Cloudflare Worker TikTok Edge Resolver (v2).
 *
 * Chạy trên Cloudflare Workers Free tier (100,000 req/ngày, 10ms CPU/req, $0/tháng):
 * - Tương thích ngược 100% với schema v1 của `tiktok-resolver.*.workers.dev`
 *   (`success`, `username`, `is_live`, `room_id`, `nickname`, `avatar_url`,
 *   `follower_count`, `title`, `stream_url`, `checked_from_region`, `timestamp`, `cached`).
 * - Nâng cấp v2:
 *   1. Trả đầy đủ danh sách `stream_urls` (tất cả chất lượng FLV + HLS từ
 *      `flv_pull_url`, `hls_pull_url`, `live_core_sdk_data`) để VPS Master & Edge Node
 *      không cần chạm `webcast.tiktok.com` từ IP VPS.
 *   2. Nhận `?room_id=...` và trả `room_checked: true` sau khi tự cross-check
 *      `webcast/room/info` ngay tại Cloudflare Edge.
 *   3. Edge Cache (`caches.default`, 15s khi live / 30s khi offline, bypass bằng `&nocache=1`).
 *   4. Bảo vệ tùy chọn bằng Wrangler secret `RESOLVER_API_KEY` qua header `X-Resolver-Key`
 *      (so sánh hằng thời gian bằng Web Crypto SHA-256 + `timingSafeEqual`).
 *   5. Hỗ trợ `POST /batch` (tối đa 10 username/lần gọi) và `GET /health`.
 */

interface ResolverEnv {
  CACHE_TTL_LIVE_SECONDS?: string;
  CACHE_TTL_OFFLINE_SECONDS?: string;
  /** Required shared secret (wrangler secret put RESOLVER_API_KEY) unless ALLOW_UNAUTHENTICATED_DEV="true". */
  RESOLVER_API_KEY?: string;
  /** Explicit dev-only opt-in to run without RESOLVER_API_KEY; never set in production. */
  ALLOW_UNAUTHENTICATED_DEV?: string;
  /** Optional TikTok cookie jar for gated rooms (wrangler secret put TIKTOK_COOKIE_SESSION). */
  TIKTOK_COOKIE_SESSION?: string;
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface RequestWithCf extends Request {
  cf?: {
    colo?: string;
    country?: string;
  };
}

interface StreamCandidate {
  url: string;
  protocol: "flv" | "hls";
  quality: string;
}

interface ResolveDiagnostics {
  api_live: boolean;
  api_live_status: number | null;
  html_scrape: boolean;
  html_room_found: boolean;
  room_info: boolean;
}

interface ResolveResult {
  success: boolean;
  username: string;
  is_live: boolean;
  room_id: string | null;
  room_checked: boolean;
  nickname: string | null;
  avatar_url: string | null;
  follower_count: number | null;
  title: string | null;
  stream_url: string | null;
  stream_urls: StreamCandidate[];
  checked_from_region: string;
  timestamp: string;
  cached: boolean;
  stale?: boolean;
  error?: string;
  diagnostics?: ResolveDiagnostics;
}

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const USERNAME_RE = /^[A-Za-z0-9._]{1,64}$/;
const ROOM_ID_RE = /^[1-9][0-9]{4,24}$/;
const UPSTREAM_TIMEOUT_MS = 5_500;
const HTML_UPSTREAM_TIMEOUT_MS = 3_500;
const MAX_HTML_BYTES = 512 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_BODY_BYTES = 16 * 1024;
const MAX_BATCH_SIZE = 10;
// Stale-if-error + edge circuit-breaker: when TikTok throttles the shared edge
// IP during poller bursts, serve the last-good result instead of success:false
// and skip upstream for a short cooldown so the IP can recover.
const STALE_STORE_TTL_SECONDS = 300;
const STALE_MAX_AGE_SECONDS = 120;
const DEGRADED_TTL_SECONDS = 15;

const QUALITY_MAP: Record<string, string> = {
  FULL_HD1: "source",
  ORIGIN: "source",
  HD1: "hd",
  SD2: "sd",
  SD1: "ld",
};

const SDK_QUALITY_MAP: Record<string, string> = {
  origin: "source",
  uhd_60: "source",
  uhd: "source",
  hd_60: "hd",
  hd: "hd",
  sd: "sd",
  ld: "ld",
  ao: "audio",
};

const QUALITY_RANK: Record<string, number> = {
  source: 0,
  hd: 1,
  sd: 2,
  ld: 3,
  audio: 4,
};

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function jsonResponse(payload: unknown, status = 200, cacheControl = "no-store"): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "Cache-Control": cacheControl,
    },
  });
}

function parsePositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function normalizeRoomId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return ROOM_ID_RE.test(s) ? s : null;
}

function firstUrl(obj: unknown): string | null {
  if (typeof obj === "string" && obj.startsWith("http")) return obj;
  if (obj && typeof obj === "object") {
    const rec = obj as Record<string, unknown>;
    const list = rec.url_list ?? rec.urlList;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === "string" && item.startsWith("http")) return item;
      }
    }
  }
  return null;
}

function parseIntOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function trimChar(input: string, ch: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && input[start] === ch) start += 1;
  while (end > start && input[end - 1] === ch) end -= 1;
  return input.slice(start, end);
}

function buildCookieHeader(rawCookie: string | undefined): string | null {
  const sanitized = (rawCookie ?? "").replace(/[\r\n]/g, "").trim();
  const clean = trimChar(sanitized, ";").trim();
  if (!clean) return null;
  if (clean.includes("=")) return clean;
  return `sessionid=${clean}; sessionid_ss=${clean}; sid_tt=${clean}`;
}

function buildUpstreamHeaders(env: ResolverEnv, withCookie: boolean): HeadersInit {
  const headers: Record<string, string> = {
    "User-Agent": BROWSER_UA,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: "https://www.tiktok.com/",
  };
  if (withCookie) {
    const cookie = buildCookieHeader(env.TIKTOK_COOKIE_SESSION);
    if (cookie) headers.Cookie = cookie;
  }
  return headers;
}

async function verifyResolverKey(provided: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: ArrayBuffer, y: ArrayBuffer) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  const va = new Uint8Array(a);
  const vb = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < va.length; i += 1) {
    diff |= va[i] ^ vb[i];
  }
  return diff === 0;
}

async function readBoundedStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  rejectOnOverflow = false,
): Promise<string | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (received + value.byteLength > maxBytes) {
        if (rejectOnOverflow) {
          await reader.cancel("payload_too_large").catch(() => {});
          return null;
        }
        const remaining = maxBytes - received;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          received += remaining;
        }
        break;
      }
      chunks.push(value);
      received += value.byteLength;
      if (received >= maxBytes && !rejectOnOverflow) {
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

async function fetchJsonWithTimeout(
  url: string,
  headers: HeadersInit,
  timeoutMs = UPSTREAM_TIMEOUT_MS,
): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const text = res.body
      ? await readBoundedStream(res.body, MAX_JSON_BYTES, true)
      : await res.text();
    if (!text || !text.trim() || text.length > MAX_JSON_BYTES) return null;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBoundedText(
  url: string,
  headers: HeadersInit,
  maxBytes = MAX_HTML_BYTES,
  timeoutMs = UPSTREAM_TIMEOUT_MS,
  redirect: RequestRedirect = "manual",
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers,
      redirect,
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    return await readBoundedStream(res.body, maxBytes, false);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseStreamUrlObject(streamUrlObj: unknown): StreamCandidate[] {
  if (!streamUrlObj || typeof streamUrlObj !== "object") return [];
  const stream = streamUrlObj as Record<string, unknown>;
  const raw: StreamCandidate[] = [];

  const pushCandidate = (quality: string, protocol: "flv" | "hls", urlVal: unknown) => {
    if (typeof urlVal === "string" && urlVal.startsWith("http")) {
      raw.push({ url: urlVal, protocol, quality });
    }
  };

  const flvPull = stream.flv_pull_url ?? stream.flvPullUrl;
  if (flvPull && typeof flvPull === "object") {
    for (const [k, v] of Object.entries(flvPull as Record<string, unknown>)) {
      pushCandidate(QUALITY_MAP[k] ?? "sd", "flv", v);
    }
  }

  pushCandidate("source", "hls", stream.hls_pull_url ?? stream.hlsPullUrl);

  const sdkRoot = (stream.live_core_sdk_data ?? stream.liveCoreSdkData ?? stream) as Record<
    string,
    unknown
  >;
  const pullData = (sdkRoot.pull_data ?? sdkRoot.pullData) as Record<string, unknown> | undefined;
  const rawSdkStream = pullData?.stream_data ?? pullData?.streamData;
  if (typeof rawSdkStream === "string" && rawSdkStream.trim()) {
    try {
      const parsedSdk = JSON.parse(rawSdkStream) as { data?: Record<string, unknown> };
      const sdkData = parsedSdk?.data;
      if (sdkData && typeof sdkData === "object") {
        for (const [qKey, entry] of Object.entries(sdkData)) {
          const main = (entry as Record<string, unknown> | null)?.main as Record<string, unknown> | undefined;
          if (!main) continue;
          const quality = SDK_QUALITY_MAP[qKey.toLowerCase()] ?? "sd";
          pushCandidate(quality, "flv", main.flv);
          pushCandidate(quality, "hls", main.hls);
        }
      }
    } catch {
      // Ignore malformed nested stream_data
    }
  }

  raw.sort((a, b) => {
    const qa = QUALITY_RANK[a.quality] ?? 99;
    const qb = QUALITY_RANK[b.quality] ?? 99;
    if (qa !== qb) return qa - qb;
    if (a.protocol !== b.protocol) return a.protocol === "flv" ? -1 : 1;
    return 0;
  });

  const seenUrl = new Set<string>();
  const seenTierProto = new Set<string>();
  const unique: StreamCandidate[] = [];
  for (const item of raw) {
    if (seenUrl.has(item.url)) continue;
    const tierKey = `${item.quality}:${item.protocol}`;
    if (seenTierProto.has(tierKey)) continue;
    seenUrl.add(item.url);
    seenTierProto.add(tierKey);
    unique.push(item);
  }
  return unique;
}

function extractRoomIdFromHtml(html: string): string | null {
  const patterns = [
    /\\?"roomId\\?"\s*:\s*\\?"([1-9][0-9]{4,24})\\?"/,
    /\\?"room_id\\?"\s*:\s*\\?"([1-9][0-9]{4,24})\\?"/,
    /room_id=([1-9][0-9]{4,24})/,
    /\\?"liveRoomId\\?"\s*:\s*\\?"([1-9][0-9]{4,24})\\?"/,
    /\/live\/([1-9][0-9]{9,24})/,
  ];
  for (const re of patterns) {
    const match = html.match(re);
    if (match?.[1]) return match[1];
  }
  return null;
}

async function resolveTikTokUser(
  username: string,
  hintRoomId: string | null,
  region: string,
  env: ResolverEnv,
): Promise<ResolveResult> {
  const timestamp = new Date().toISOString();
  let roomId: string | null = hintRoomId;
  let isLive = false;
  let roomChecked = false;
  let nickname: string | null = null;
  let avatarUrl: string | null = null;
  let followerCount: number | null = null;
  let title: string | null = null;
  let streamUrls: StreamCandidate[] = [];
  let apiLiveOk = false;
  let apiLiveStatusCode: number | null = null;
  let htmlScrapeOk = false;
  let htmlRoomFound = false;

  const jsonHeaders = buildUpstreamHeaders(env, true);

  // Step 1: TikTok api-live/user/room (fast JSON metadata + room_id + optional streamUrl)
  const userRoomPayload = await fetchJsonWithTimeout(
    `https://www.tiktok.com/api-live/user/room/?aid=1988&sourceType=54&uniqueId=${encodeURIComponent(username)}`,
    jsonHeaders,
  );

  if (userRoomPayload) {
    const rawStatusCode = userRoomPayload.statusCode;
    apiLiveStatusCode = typeof rawStatusCode === "number" ? rawStatusCode : null;
    const data = (userRoomPayload.data ?? {}) as Record<string, unknown>;
    const user = (data.user ?? {}) as Record<string, unknown>;
    const liveRoom = (data.liveRoom ?? {}) as Record<string, unknown>;
    const stats = (data.stats ?? {}) as Record<string, unknown>;

    const hasApiProfile =
      Object.keys(user).length > 0 &&
      Boolean(
        user.id ||
          user.uid ||
          user.uniqueId ||
          user.unique_id ||
          user.nickname ||
          user.secUid ||
          user.roomId,
      );
    const hasApiRoom = Object.keys(liveRoom).length > 0;
    apiLiveOk = hasApiProfile || hasApiRoom;

    const apiRoomId = apiLiveOk
      ? normalizeRoomId(user.roomId ?? liveRoom.roomId ?? liveRoom.id)
      : null;
    if (apiRoomId) roomId = apiRoomId;

    if (hasApiProfile) {
      nickname = typeof user.nickname === "string" && user.nickname ? user.nickname : nickname;
      avatarUrl =
        firstUrl(user.avatarLarger) ??
        firstUrl(user.avatarMedium) ??
        firstUrl(user.avatarThumb) ??
        avatarUrl;
      followerCount = parseIntOrNull(stats.followerCount ?? user.followerCount) ?? followerCount;
    }
    if (typeof liveRoom.title === "string" && liveRoom.title) title = liveRoom.title;

    if (liveRoom.status === 2) {
      isLive = true;
    }
    const inlineStreams = parseStreamUrlObject(
      liveRoom.streamUrl ?? liveRoom.stream_url ?? liveRoom.streamData,
    );
    if (inlineStreams.length > 0) {
      streamUrls = inlineStreams;
      if (liveRoom.status === undefined || liveRoom.status === 2) {
        isLive = true;
      }
    }
  }

  // Step 2: If room_id is still unknown, fall back to bounded live HTML scrape.
  // Try anonymous first (TikTok WAF often 403s HTML when a cookie jar is sent),
  // then retry with cookies because some gated pages only answer when logged in.
  if (!roomId) {
    const livePageUrl = `https://www.tiktok.com/@${encodeURIComponent(username)}/live`;
    const scrapeHeaderVariants = [
      buildUpstreamHeaders(env, false),
      buildUpstreamHeaders(env, true),
    ];
    for (const headers of scrapeHeaderVariants) {
      const html = await fetchBoundedText(
        livePageUrl,
        headers,
        MAX_HTML_BYTES,
        HTML_UPSTREAM_TIMEOUT_MS,
        "follow",
      );
      if (!html) continue;
      htmlScrapeOk = true;
      const scrapedId = extractRoomIdFromHtml(html);
      if (scrapedId) {
        roomId = scrapedId;
        htmlRoomFound = true;
        break;
      }
    }
  }

  // Step 3: Authoritative webcast/room/info check + full FLV/HLS rendition extraction
  if (roomId) {
    const roomPayload = await fetchJsonWithTimeout(
      `https://webcast.tiktok.com/webcast/room/info/?aid=1988&room_id=${encodeURIComponent(roomId)}`,
      jsonHeaders,
    );
    if (roomPayload) {
      const rData = (roomPayload.data ?? {}) as Record<string, unknown>;
      if (typeof rData.status === "number") {
        roomChecked = true;
        isLive = rData.status === 2;
      }
      if (typeof rData.title === "string" && rData.title) {
        title = rData.title;
      }
      const owner = (rData.owner ?? {}) as Record<string, unknown>;
      if (typeof owner.nickname === "string" && owner.nickname && !nickname) {
        nickname = owner.nickname;
      }
      if (!avatarUrl) {
        avatarUrl =
          firstUrl(owner.avatar_large) ??
          firstUrl(owner.avatar_medium) ??
          firstUrl(owner.avatar_thumb);
      }
      if (followerCount === null) {
        const followInfo = (owner.follow_info ?? {}) as Record<string, unknown>;
        followerCount = parseIntOrNull(followInfo.follower_count);
      }

      if (isLive) {
        const roomStreams = parseStreamUrlObject(rData.stream_url);
        if (roomStreams.length > 0) {
          streamUrls = roomStreams;
        }
      } else {
        streamUrls = [];
      }
    }
  }

  const upstreamUsable = apiLiveOk || roomChecked || htmlRoomFound;

  return {
    success: upstreamUsable,
    username,
    is_live: isLive,
    room_id: roomId,
    room_checked: roomChecked,
    nickname,
    avatar_url: avatarUrl,
    follower_count: followerCount,
    title: title ?? nickname,
    stream_url: isLive && streamUrls.length > 0 ? streamUrls[0].url : null,
    stream_urls: isLive ? streamUrls : [],
    checked_from_region: region,
    timestamp,
    cached: false,
    ...(upstreamUsable ? {} : { error: "Upstream resolution unavailable" }),
    diagnostics: {
      api_live: apiLiveOk,
      api_live_status: apiLiveStatusCode,
      html_scrape: htmlScrapeOk,
      html_room_found: htmlRoomFound,
      room_info: roomChecked,
    },
  };
}

async function readFreshStale(
  edgeCache: Cache,
  staleKey: Request,
): Promise<ResolveResult | null> {
  try {
    const hit = await edgeCache.match(staleKey);
    if (!hit) return null;
    const data = (await hit.json()) as ResolveResult;
    if (!data || data.success !== true) return null;
    const ageMs = Date.now() - Date.parse(data.timestamp);
    if (!Number.isFinite(ageMs) || ageMs > STALE_MAX_AGE_SECONDS * 1000) return null;
    return data;
  } catch {
    return null;
  }
}

async function resolveWithEdgeCache(
  username: string,
  hintRoomId: string | null,
  bypassCache: boolean,
  region: string,
  origin: string,
  env: ResolverEnv,
  ctx?: ExecutionContextLike,
): Promise<ResolveResult> {
  const edgeCache =
    typeof caches !== "undefined" ? (caches as unknown as { default?: Cache }).default : undefined;

  const cacheUrl = new URL("/__cache/v2", origin);
  cacheUrl.searchParams.set("u", username.toLowerCase());
  if (hintRoomId) cacheUrl.searchParams.set("r", hintRoomId);
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  const staleUrl = new URL("/__cache/v2/stale", origin);
  staleUrl.searchParams.set("u", username.toLowerCase());
  const staleKey = new Request(staleUrl.toString(), { method: "GET" });
  const degradedKey = new Request(new URL("/__cache/v2/degraded", origin).toString(), {
    method: "GET",
  });

  if (!bypassCache && edgeCache) {
    try {
      const hit = await edgeCache.match(cacheKey);
      if (hit) {
        const data = (await hit.json()) as ResolveResult;
        return { ...data, cached: true };
      }
    } catch {
      // Ignore cache read error and proceed to live fetch
    }

    // Edge circuit-breaker: upstream recently failed (throttle) -> serve the
    // last-good result immediately instead of hammering the blocked edge IP.
    try {
      const degraded = await edgeCache.match(degradedKey);
      if (degraded) {
        const stale = await readFreshStale(edgeCache, staleKey);
        if (stale) return { ...stale, cached: true, stale: true };
      }
    } catch {
      // Ignore and proceed to live fetch
    }
  }

  const fresh = await resolveTikTokUser(username, hintRoomId, region, env);

  if (edgeCache && fresh.success && !bypassCache) {
    const ttlLive = parsePositiveInt(env.CACHE_TTL_LIVE_SECONDS, 15, 5, 120);
    const ttlOffline = parsePositiveInt(env.CACHE_TTL_OFFLINE_SECONDS, 30, 5, 300);
    const ttl = fresh.is_live ? ttlLive : ttlOffline;
    const toStore = new Response(JSON.stringify(fresh), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${ttl}`,
      },
    });
    const staleStore = new Response(JSON.stringify(fresh), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${STALE_STORE_TTL_SECONDS}`,
      },
    });
    const putPromise = edgeCache.put(cacheKey, toStore).catch(() => {});
    const stalePut = edgeCache.put(staleKey, staleStore).catch(() => {});
    if (ctx) {
      ctx.waitUntil(Promise.all([putPromise, stalePut]));
    } else {
      await Promise.all([putPromise, stalePut]);
    }
    return fresh;
  }

  // Upstream unusable (likely TikTok throttling the shared edge IP). Record a
  // short cooldown and fall back to the last-good result when available.
  if (edgeCache && !bypassCache) {
    const diag = fresh.diagnostics;
    const throttleLike =
      !!diag && (diag.api_live_status === null || diag.api_live_status === 19881007);
    if (throttleLike) {
      const marker = new Response(JSON.stringify({ ts: Date.now() }), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${DEGRADED_TTL_SECONDS}`,
        },
      });
      const mp = edgeCache.put(degradedKey, marker).catch(() => {});
      if (ctx) {
        ctx.waitUntil(mp);
      } else {
        await mp;
      }
    }
    const stale = await readFreshStale(edgeCache, staleKey);
    if (stale) return { ...stale, cached: true, stale: true };
  }

  return fresh;
}

export default {
  async fetch(
    request: RequestWithCf,
    env: ResolverEnv,
    ctx: ExecutionContextLike,
  ): Promise<Response> {
    const url = new URL(request.url);
    const region = request.cf?.colo ?? request.cf?.country ?? "EDGE";

    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResponse({
        status: "ok",
        version: "2.1.0",
        region,
      });
    }

    const expectedKey = (env.RESOLVER_API_KEY ?? "").trim();
    const allowUnauthDev = (env.ALLOW_UNAUTHENTICATED_DEV ?? "").trim().toLowerCase() === "true";
    if (!expectedKey) {
      if (!allowUnauthDev) {
        return jsonResponse(
          { success: false, error: "Resolver authentication is not configured" },
          503,
        );
      }
    } else {
      const providedKey = (request.headers.get("X-Resolver-Key") ?? "").trim();
      if (!providedKey || !(await verifyResolverKey(providedKey, expectedKey))) {
        console.error(
          JSON.stringify({
            component: "tiktok-resolver",
            event: "unauthorized",
            path: url.pathname,
            region,
          }),
        );
        return jsonResponse({ success: false, error: "Unauthorized" }, 401);
      }
    }

    try {
      // Batch check: POST /batch { "targets": [{ "username": "a", "room_id": "..." }, ...] }
      if (url.pathname === "/batch" && request.method === "POST") {
        const contentLen = Number(request.headers.get("content-length") ?? "0");
        if (Number.isFinite(contentLen) && contentLen > MAX_BATCH_BODY_BYTES) {
          return jsonResponse({ success: false, error: "Request body too large" }, 413);
        }
        const rawBatchText = request.body
          ? await readBoundedStream(request.body, MAX_BATCH_BODY_BYTES, true)
          : await request.text();
        if (rawBatchText === null || rawBatchText.length > MAX_BATCH_BODY_BYTES) {
          return jsonResponse({ success: false, error: "Request body too large" }, 413);
        }
        let body: unknown;
        try {
          body = JSON.parse(rawBatchText);
        } catch {
          return jsonResponse({ success: false, error: "Invalid JSON body" }, 400);
        }
        const rawTargets = (body as { targets?: unknown } | null)?.targets;
        if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
          return jsonResponse({ success: false, error: "targets must be a non-empty array" }, 400);
        }
        const bypassCache = url.searchParams.get("nocache") === "1";
        const items = rawTargets.slice(0, MAX_BATCH_SIZE).map((entry) => {
          if (typeof entry === "string") {
            return { username: entry.replace(/^@+/, "").trim(), roomId: null };
          }
          const rec = (entry ?? {}) as Record<string, unknown>;
          return {
            username: String(rec.username ?? "").replace(/^@+/, "").trim(),
            roomId: normalizeRoomId(rec.room_id),
          };
        });

        const results: ResolveResult[] = [];
        const concurrency = 5;
        for (let i = 0; i < items.length; i += concurrency) {
          const slice = items.slice(i, i + concurrency);
          const batchRes = await Promise.all(
            slice.map(async (item) => {
              if (!USERNAME_RE.test(item.username)) {
                return {
                  success: false,
                  username: item.username,
                  is_live: false,
                  room_id: null,
                  room_checked: false,
                  nickname: null,
                  avatar_url: null,
                  follower_count: null,
                  title: null,
                  stream_url: null,
                  stream_urls: [],
                  checked_from_region: region,
                  timestamp: new Date().toISOString(),
                  cached: false,
                  error: "Invalid username",
                };
              }
              return resolveWithEdgeCache(
                item.username,
                item.roomId,
                bypassCache,
                region,
                url.origin,
                env,
                ctx,
              );
            }),
          );
          results.push(...batchRes);
        }
        return jsonResponse({ success: true, count: results.length, results });
      }

      if (request.method !== "GET") {
        return jsonResponse({ success: false, error: "Method not allowed" }, 405);
      }

      const rawUsername = (url.searchParams.get("username") ?? "").replace(/^@+/, "").trim();
      if (!rawUsername || !USERNAME_RE.test(rawUsername)) {
        return jsonResponse(
          { success: false, error: "Missing or invalid username query parameter" },
          400,
        );
      }

      const hintRoomId = normalizeRoomId(url.searchParams.get("room_id"));
      const bypassCache = url.searchParams.get("nocache") === "1";

      const result = await resolveWithEdgeCache(
        rawUsername,
        hintRoomId,
        bypassCache,
        region,
        url.origin,
        env,
        ctx,
      );

      console.log(
        JSON.stringify({
          component: "tiktok-resolver",
          event: "resolved",
          username: rawUsername,
          is_live: result.is_live,
          room_checked: result.room_checked,
          streams: result.stream_urls.length,
          cached: result.cached,
          region,
          diagnostics: result.diagnostics,
        }),
      );

      return jsonResponse(result, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      console.error(
        JSON.stringify({
          component: "tiktok-resolver",
          event: "unhandled_error",
          error: msg,
          region,
        }),
      );
      return jsonResponse({ success: false, error: "Resolver error" }, 500);
    }
  },
};
