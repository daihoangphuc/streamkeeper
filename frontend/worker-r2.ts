/**
 * Optional Cloudflare R2 Edge direct-serve helper for signed media assets:
 *  1. Thumbnails & storyboards (`<session>/thumb.webp`, `storyboard.jpg`)
 *  2. HLS segments (`hot/<session>/seg_*.ts|m4s`, `init*.mp4`). `R2_SEGMENT_MODE`
 *     controls lookup: `early` (default, only first `R2_HOT_EARLY_SEGMENTS`),
 *     `full` (any segment mirrored under `hot/`), or `off`. Objects live as long
 *     as their recording and are deleted by the backend deletion pipeline.
 *  3. Direct-to-R2 distributed MP4 exports (`exports/<job_id>.mp4`)
 *
 * When both `R2_ASSETS` (R2 bucket binding) and `MEDIA_SIGNING_SECRET` (= VPS `SECRET_KEY`)
 * are configured on the Cloudflare Worker, valid signed `/media/*` requests are verified with
 * Web Crypto HMAC-SHA256 at the Edge (100% parity with `backend/packages/storage/signing.py`)
 * and served straight from Cloudflare R2 ($0 egress, 0 VPS origin traffic).
 *
 * When either binding/secret is unset, or on an R2 miss, returns `null` to fall back
 * transparently to the VPS origin.
 */

export interface R2HttpMetadataLike {
  contentType?: string;
}

export interface R2ObjectBodyLike {
  body: ReadableStream<Uint8Array> | null;
  text?: () => Promise<string>;
  httpEtag?: string;
  etag?: string;
  size?: number;
  httpMetadata?: R2HttpMetadataLike;
}

export interface R2GetOptionsLike {
  range?: { offset: number; length: number };
}

export interface R2BucketLike {
  get(key: string, options?: R2GetOptionsLike): Promise<R2ObjectBodyLike | null>;
  head?(key: string): Promise<Omit<R2ObjectBodyLike, "body"> | null>;
  put?(key: string, value: string, options?: unknown): Promise<unknown>;
}

export interface R2AssetsEnv {
  R2_ASSETS?: R2BucketLike;
  MEDIA_SIGNING_SECRET?: string;
  R2_HOT_EARLY_SEGMENTS?: string;
  R2_SEGMENT_MODE?: string;
}

const R2_THUMB_ASSET_RE = /(?:^|\/)(?:thumb\.(?:webp|jpg|jpeg|png)|storyboard\.jpg)$/i;
const R2_HOT_SEG_RE =
  /(?:^|\/)(?:seg_\d{5,8}(?:_(?:p|part)\d+)?\.(?:ts|m4s)|init(?:_\d{5,8})?\.mp4)$/i;
const R2_EXPORT_MP4_RE = /^exports\/[A-Za-z0-9_-]{8,96}\.mp4$/;
const SEG_RANGE_RE = /^(\d+)-(\d+)$/;
const SEG_FILE_INDEX_RE = /^seg_(\d+)(?:_(?:p|part)\d+)?\.(?:ts|m4s)$/i;
const INIT_FILE_RE = /^init(?:_\d{5,8})?\.mp4$/i;
const SAFE_MANIFEST_RE = /^[A-Za-z0-9._-]+\.m3u8$/i;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!HEX_SHA256_RE.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function getHmacKey(secret: string): Promise<CryptoKey> {
  const keyText = secret.trim();
  let cached = hmacKeyCache.get(keyText);
  if (!cached) {
    cached = crypto.subtle.importKey(
      "raw",
      toArrayBuffer(new TextEncoder().encode(keyText)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    if (hmacKeyCache.size > 4) hmacKeyCache.clear();
    hmacKeyCache.set(keyText, cached);
  }
  try {
    return await cached;
  } catch (err) {
    hmacKeyCache.delete(keyText);
    throw err;
  }
}

export function extractCleanMediaKey(pathname: string): string | null {
  if (!pathname.startsWith("/media/")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname.slice("/media/".length)).replace(/^\/+/, "");
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\\") || decoded.includes("\0") || decoded.includes(":")) {
    return null;
  }
  const parts = decoded.split("/");
  if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return decoded;
}

export type R2AssetLookup = {
  kind: "thumb" | "hot_segment" | "export_mp4";
  r2Key: string;
};

export function resolveR2EdgeAsset(cleanKey: string): R2AssetLookup | null {
  if (R2_THUMB_ASSET_RE.test(cleanKey)) {
    return { kind: "thumb", r2Key: cleanKey };
  }
  if (R2_HOT_SEG_RE.test(cleanKey)) {
    return { kind: "hot_segment", r2Key: `hot/${cleanKey}` };
  }
  if (R2_EXPORT_MP4_RE.test(cleanKey)) {
    return { kind: "export_mp4", r2Key: cleanKey };
  }
  return null;
}

export function isR2EdgeAssetKey(cleanKey: string): boolean {
  return resolveR2EdgeAsset(cleanKey) !== null;
}

function parseSegmentIndex(cleanKey: string): number | null {
  const filename = cleanKey.slice(cleanKey.lastIndexOf("/") + 1);
  const m = filename.match(SEG_FILE_INDEX_RE);
  if (!m?.[1]) return null;
  const idx = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(idx) && idx >= 0 ? idx : null;
}

function isSafeManifestName(name: string): boolean {
  return Boolean(name && !name.includes("..") && SAFE_MANIFEST_RE.test(name));
}

export async function verifySignedMediaAtEdge(
  url: URL,
  cleanKey: string,
  secret: string,
  nowEpochSec: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const expRaw = url.searchParams.get("exp")?.trim() ?? "";
  const sigRaw = url.searchParams.get("sig")?.trim() ?? "";
  if (!/^\d+$/.test(expRaw) || !sigRaw) return false;
  const expNum = Number(expRaw);
  if (!Number.isSafeInteger(expNum) || expNum < nowEpochSec) return false;

  const sigBytes = hexToBytes(sigRaw);
  if (!sigBytes) return false;

  const pParam = url.searchParams.get("p");
  const isPrefix = pParam === "1" || pParam === "true";
  const dlParam = url.searchParams.get("dl");
  const isDownload = dlParam === "1" || dlParam === "true";

  let message: string;
  if (isPrefix) {
    // Parity with backend/packages/storage/signing.py::verify_prefix
    if (isDownload) return false;
    const slash = cleanKey.lastIndexOf("/");
    const prefix = slash >= 0 ? cleanKey.slice(0, slash) : "";
    const filename = slash >= 0 ? cleanKey.slice(slash + 1) : cleanKey;
    const rawRange = (url.searchParams.get("r") ?? "").trim();
    const rawManifest = (url.searchParams.get("m") ?? "").trim();
    const isMaster = (url.searchParams.get("v") ?? "").trim() === "1";

    if (isMaster) {
      // ABR master grant parity with signing.py verify_prefix(master=True).
      if (rawRange) return false;
      const lowIdx = cleanKey.lastIndexOf("/low/");
      const base = lowIdx >= 0 ? cleanKey.slice(0, lowIdx) : prefix;
      const rel = lowIdx >= 0 ? `low/${cleanKey.slice(lowIdx + 5)}` : filename;
      if (!base) return false;
      const relName = rel.slice(rel.lastIndexOf("/") + 1);
      const allowed =
        rel === "master.m3u8" ||
        rel === "index.m3u8" ||
        rel === "low/index.m3u8" ||
        ((rel.match(/\//g) ?? []).length <= 1 &&
          (parseSegmentIndex(rel) !== null || INIT_FILE_RE.test(relName)) &&
          (!rel.includes("/") || rel.startsWith("low/")));
      if (!allowed) return false;
      message = `prefix:${base}:${expNum}:master:master.m3u8`;
    } else if (rawRange) {
      const rm = rawRange.match(SEG_RANGE_RE);
      if (!rm) return false;
      const startIdx = Number.parseInt(rm[1]!, 10);
      const endIdx = Number.parseInt(rm[2]!, 10);
      if (!Number.isSafeInteger(startIdx) || !Number.isSafeInteger(endIdx) || endIdx < startIdx) {
        return false;
      }
      const segIdx = parseSegmentIndex(cleanKey);
      const inRangeTs = segIdx !== null && segIdx >= startIdx && segIdx <= endIdx;
      const isInitMp4 = INIT_FILE_RE.test(filename);
      const canonicalRange = `${startIdx}-${endIdx}`;
      if (rawManifest) {
        if (!isSafeManifestName(rawManifest)) return false;
        if (filename !== rawManifest && !inRangeTs && !isInitMp4) return false;
        message = `prefix:${prefix}:${expNum}:${canonicalRange}:${rawManifest}`;
      } else {
        const isClipManifest =
          filename.toLowerCase().startsWith("clip_") && filename.toLowerCase().endsWith(".m3u8");
        if (!isClipManifest && !inRangeTs && !isInitMp4) return false;
        message = `prefix:${prefix}:${expNum}:${canonicalRange}`;
      }
    } else if (rawManifest) {
      // Manifest-bound grant (no range): only this manifest plus
      // segment/init siblings.
      if (!isSafeManifestName(rawManifest)) return false;
      const isSegment = parseSegmentIndex(cleanKey) !== null;
      const isInitMp4 = INIT_FILE_RE.test(filename);
      if (filename !== rawManifest && !isSegment && !isInitMp4) return false;
      message = `prefix:${prefix}:${expNum}:manifest:${rawManifest}`;
    } else {
      // Bare prefix grants are no longer accepted.
      return false;
    }
  } else {
    message = `${cleanKey}:${expNum}:${isDownload ? 1 : 0}`;
  }

  try {
    const key = await getHmacKey(secret);
    return await crypto.subtle.verify(
      "HMAC",
      key,
      toArrayBuffer(sigBytes),
      toArrayBuffer(new TextEncoder().encode(message)),
    );
  } catch {
    return false;
  }
}

function guessContentType(cleanKey: string, kind: R2AssetLookup["kind"]): string {
  const lower = cleanKey.toLowerCase();
  if (kind === "hot_segment") {
    if (lower.endsWith(".m4s")) return "video/iso.segment";
    if (lower.endsWith(".mp4")) return "video/mp4";
    return "video/mp2t";
  }
  if (kind === "export_mp4") return "video/mp4";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".png")) return "image/png";
  return "image/jpeg";
}

function parseSingleByteRange(
  header: string | null,
  totalSize: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) return null;
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(",")) return null;
  const dash = spec.indexOf("-");
  if (dash < 0) return null;
  const startRaw = spec.slice(0, dash).trim();
  const endRaw = spec.slice(dash + 1).trim();
  if (!startRaw && !endRaw) return null;

  if (!startRaw) {
    if (!/^\d+$/.test(endRaw)) return null;
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || totalSize <= 0) return "unsatisfiable";
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }
  if (!/^\d+$/.test(startRaw)) return null;
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || totalSize <= 0 || start >= totalSize) return "unsatisfiable";
  if (!endRaw) {
    return { start, end: totalSize - 1 };
  }
  if (!/^\d+$/.test(endRaw)) return null;
  const end = Math.min(totalSize - 1, Number(endRaw));
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end };
}

function trimEdgeDotsAndUnderscores(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value.charCodeAt(start) === 46 || value.charCodeAt(start) === 95)) {
    start += 1;
  }
  while (end > start && (value.charCodeAt(end - 1) === 46 || value.charCodeAt(end - 1) === 95)) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function safeDownloadFilename(cleanKey: string): string {
  const base = cleanKey.slice(cleanKey.lastIndexOf("/") + 1);
  const sanitized = base.replace(/[^A-Za-z0-9._-]+/g, "_");
  const cleaned = trimEdgeDotsAndUnderscores(sanitized);
  return cleaned ? cleaned.slice(0, 128) : "recording.mp4";
}

export async function tryServeSignedR2Asset(
  request: Request,
  url: URL,
  env: R2AssetsEnv,
  opts?: { alreadyVerified?: boolean },
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const secret = env.MEDIA_SIGNING_SECRET?.trim();
  if (!env.R2_ASSETS || !secret) return null;

  const cleanKey = extractCleanMediaKey(url.pathname);
  if (!cleanKey) return null;
  const lookup = resolveR2EdgeAsset(cleanKey);
  if (!lookup) return null;
  if (lookup.kind === "hot_segment") {
    const pParam = url.searchParams.get("p");
    if (pParam !== "1" && pParam !== "true") return null;
  }

  const valid = opts?.alreadyVerified ? true : await verifySignedMediaAtEdge(url, cleanKey, secret);
  if (!valid) {
    return new Response(JSON.stringify({ detail: "invalid or expired link" }), {
      status: 403,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (lookup.kind === "hot_segment") {
    const rawMode = (env.R2_SEGMENT_MODE ?? "early").trim().toLowerCase();
    const segmentMode = rawMode === "off" || rawMode === "full" ? rawMode : "early";
    if (segmentMode === "off") return null;
    if (segmentMode !== "full") {
      // Early mode: only the first N segments are mirrored to R2 by the uploader
      // (backend `r2_offload_early_segments`, default 2). Validly-signed requests
      // for later segments skip the pointless R2 lookup and fall back to the VPS
      // origin (finding 18). Invalid signatures were already rejected above.
      const segIdx = parseSegmentIndex(cleanKey);
      if (segIdx !== null) {
        const parsedLimit = Number.parseInt(env.R2_HOT_EARLY_SEGMENTS ?? "2", 10);
        const hotLimit = Number.isSafeInteger(parsedLimit) && parsedLimit >= 0 ? parsedLimit : 2;
        if (segIdx >= hotLimit) return null;
      }
    }
  }

  const rangeHeader = request.headers.get("range");
  const isHead = request.method === "HEAD";
  let object: R2ObjectBodyLike | null = null;
  let headMeta: Omit<R2ObjectBodyLike, "body"> | null = null;

  // Fast path: when R2 head() is available, use metadata-only HEAD for HEAD requests
  // and Range preflight instead of issuing a full R2 GET + stream cancel (cuts R2 RTT &
  // Class B body reads in half).
  if ((isHead || rangeHeader) && typeof env.R2_ASSETS.head === "function") {
    try {
      headMeta = await env.R2_ASSETS.head(lookup.r2Key);
    } catch {
      return null;
    }
    if (!headMeta) return null;
  } else {
    try {
      object = await env.R2_ASSETS.get(lookup.r2Key);
    } catch {
      return null;
    }
    if (!object || !object.body) return null;
  }

  const metaSource = headMeta ?? object!;
  const totalSize =
    typeof metaSource.size === "number" && metaSource.size >= 0 ? metaSource.size : null;
  let status = 200;
  let contentLength = totalSize;
  let contentRange: string | null = null;

  if (rangeHeader && totalSize !== null) {
    const parsedRange = parseSingleByteRange(rangeHeader, totalSize);
    if (parsedRange === "unsatisfiable") {
      if (object?.body) await object.body.cancel().catch(() => {});
      return new Response(null, {
        status: 416,
        headers: {
          "Content-Range": `bytes */${totalSize}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
        },
      });
    }
    if (parsedRange) {
      const length = parsedRange.end - parsedRange.start + 1;
      status = 206;
      contentLength = length;
      contentRange = `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`;
      if (!isHead) {
        if (object?.body) await object.body.cancel().catch(() => {});
        try {
          object = await env.R2_ASSETS.get(lookup.r2Key, {
            range: { offset: parsedRange.start, length },
          });
        } catch {
          return null;
        }
        if (!object || !object.body) return null;
      }
    } else if (!isHead && !object) {
      try {
        object = await env.R2_ASSETS.get(lookup.r2Key);
      } catch {
        return null;
      }
      if (!object || !object.body) return null;
    }
  } else if (!isHead && !object) {
    try {
      object = await env.R2_ASSETS.get(lookup.r2Key);
    } catch {
      return null;
    }
    if (!object || !object.body) return null;
  }

  // Cache lifetime never outlives the signed URL that authorized it.
  const expNum = Number(url.searchParams.get("exp") ?? "");
  const remaining = Number.isSafeInteger(expNum)
    ? Math.max(0, expNum - Math.floor(Date.now() / 1000))
    : 0;
  const cacheControl =
    lookup.kind === "export_mp4"
      ? `private, max-age=${Math.min(3600, remaining)}`
      : `private, max-age=${Math.min(604800, remaining)}${remaining > 0 ? ", immutable" : ""}`;
  const sourceTag =
    lookup.kind === "hot_segment"
      ? "r2-hot-edge"
      : lookup.kind === "export_mp4"
        ? "r2-export-edge"
        : "r2-edge";

  const finalMeta = object ?? headMeta!;
  const headers = new Headers({
    "Content-Type": finalMeta.httpMetadata?.contentType || guessContentType(cleanKey, lookup.kind),
    "Cache-Control": cacheControl,
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "X-StreamKeeper-Media-Source": sourceTag,
  });
  const etag = finalMeta.httpEtag || finalMeta.etag;
  if (etag) headers.set("ETag", etag);
  if (contentLength !== null) {
    headers.set("Content-Length", String(contentLength));
  }
  if (contentRange) {
    headers.set("Content-Range", contentRange);
  }
  const dlParam = url.searchParams.get("dl");
  if (dlParam === "1" || dlParam === "true") {
    headers.set("Content-Disposition", `attachment; filename="${safeDownloadFilename(cleanKey)}"`);
  }

  if (isHead) {
    if (object?.body) await object.body.cancel().catch(() => {});
    return new Response(null, { status, headers });
  }
  return new Response(object!.body, { status, headers });
}
