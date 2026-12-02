/**
 * Optional Cloudflare R2 Edge direct-serve helper for signed media thumbnails/storyboards.
 *
 * When both `R2_ASSETS` (R2 bucket binding) and `MEDIA_SIGNING_SECRET` (= VPS `SECRET_KEY`)
 * are configured on the Cloudflare Worker, valid signed `/media/*` requests for tiny
 * cover/storyboard images are verified with Web Crypto HMAC-SHA256 at the Edge and
 * served straight from Cloudflare R2 ($0 egress, 0 VPS origin traffic).
 *
 * When either binding/secret is unset, or on an R2 miss, returns `null` to fall back
 * transparently to the VPS origin.
 */

export interface R2HttpMetadataLike {
  contentType?: string;
}

export interface R2ObjectBodyLike {
  body: ReadableStream<Uint8Array> | null;
  httpEtag?: string;
  etag?: string;
  size?: number;
  httpMetadata?: R2HttpMetadataLike;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
}

export interface R2AssetsEnv {
  R2_ASSETS?: R2BucketLike;
  MEDIA_SIGNING_SECRET?: string;
}

const R2_EDGE_ASSET_RE = /(?:^|\/)(?:thumb\.(?:webp|jpg|jpeg|png)|storyboard\.jpg)$/i;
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
  if (!decoded || decoded.includes("\\") || decoded.includes("\0")) return null;
  const parts = decoded.split("/");
  if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return decoded;
}

export function isR2EdgeAssetKey(cleanKey: string): boolean {
  return R2_EDGE_ASSET_RE.test(cleanKey);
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
    const slash = cleanKey.lastIndexOf("/");
    const prefix = slash >= 0 ? cleanKey.slice(0, slash) : "";
    message = `prefix:${prefix}:${expNum}`;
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

function guessImageContentType(cleanKey: string): string {
  const lower = cleanKey.toLowerCase();
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".png")) return "image/png";
  return "image/jpeg";
}

export async function tryServeSignedR2Asset(
  request: Request,
  url: URL,
  env: R2AssetsEnv,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const secret = env.MEDIA_SIGNING_SECRET?.trim();
  if (!env.R2_ASSETS || !secret) return null;

  const cleanKey = extractCleanMediaKey(url.pathname);
  if (!cleanKey || !isR2EdgeAssetKey(cleanKey)) return null;

  const valid = await verifySignedMediaAtEdge(url, cleanKey, secret);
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

  let object: R2ObjectBodyLike | null = null;
  try {
    object = await env.R2_ASSETS.get(cleanKey);
  } catch {
    return null;
  }
  if (!object || !object.body) return null;

  const headers = new Headers({
    "Content-Type": object.httpMetadata?.contentType || guessImageContentType(cleanKey),
    "Cache-Control": "private, max-age=604800, stale-while-revalidate=86400, immutable",
    "X-Content-Type-Options": "nosniff",
    "X-StreamKeeper-Media-Source": "r2-edge",
  });
  const etag = object.httpEtag || object.etag;
  if (etag) headers.set("ETag", etag);
  if (typeof object.size === "number" && object.size >= 0) {
    headers.set("Content-Length", String(object.size));
  }

  return new Response(request.method === "HEAD" ? null : object.body, {
    status: 200,
    headers,
  });
}
