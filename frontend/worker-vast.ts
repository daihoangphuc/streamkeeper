/**
 * Hardened server-side VAST 2.0–4.2 XML resolver for Cloudflare Workers (`/bff/vast`).
 *
 * Security & reliability guarantees:
 * - Tag URLs come strictly from server-side Worker env vars (`ADS_VAST_PREROLL_URL` /
 *   `ADS_VAST_MIDROLL_URL`), NEVER from request query params (eliminates open SSRF).
 * - Every initial URL, Wrapper redirect hop (max 3), MediaFile URL, ClickThrough URL,
 *   and tracking beacon URL is verified to be HTTPS on a public, non-private hostname.
 * - Strictly rejects VPAID / JavaScript / streaming creatives; selects only progressive
 *   `video/mp4` or `video/webm` files so third-party scripts never touch the app origin.
 * - Linear-time XML scanning (zero catastrophic regexes), 256 KiB body cap, and 2.5s
 *   total fetch deadline so slow ad networks never delay or stall the video player.
 */
import { type AdsEnv, resolvePlayerAdsConfig, sanitizePublicHttpsUrl } from "./worker-ads";

export type VastSlot = "preroll" | "midroll";

export interface VastTrackingEvents {
  start: string[];
  firstQuartile: string[];
  midpoint: string[];
  thirdQuartile: string[];
  complete: string[];
  skip: string[];
  mute: string[];
  unmute: string[];
  click: string[];
}

export interface ResolvedVastCreative {
  mediaUrl: string;
  mediaType: "video/mp4" | "video/webm";
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  skipOffsetSeconds: number | null;
  adTitle: string | null;
  clickThroughUrl: string | null;
  impressions: string[];
  tracking: VastTrackingEvents;
}

export interface VastResolveResult {
  ok: boolean;
  slot: VastSlot;
  creative?: ResolvedVastCreative;
  reason?: string;
}

const MAX_VAST_XML_BYTES = 256 * 1024;
const MAX_VAST_WRAPPER_HOPS = 3;
const VAST_FETCH_TIMEOUT_MS = 2_500;
const MAX_IMPRESSIONS = 10;
const MAX_TRACKING_PER_EVENT = 8;

const SUPPORTED_TRACKING_EVENTS = new Set<keyof Omit<VastTrackingEvents, "click">>([
  "start",
  "firstQuartile",
  "midpoint",
  "thirdQuartile",
  "complete",
  "skip",
  "mute",
  "unmute",
]);

function stripXmlComments(xml: string): string {
  let out = "";
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf("<!--", pos);
    if (start === -1) {
      out += xml.slice(pos);
      break;
    }
    out += xml.slice(pos, start);
    const end = xml.indexOf("-->", start + 4);
    if (end === -1) break;
    pos = end + 3;
  }
  return out;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#(\d{1,6});/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

function unwrapCdataAndTrim(raw: string): string {
  let s = raw.trim();
  if (s.startsWith("<![CDATA[")) {
    const endIdx = s.lastIndexOf("]]>");
    if (endIdx >= 9) {
      s = s.slice(9, endIdx).trim();
    }
  } else {
    s = decodeXmlEntities(s).trim();
  }
  return s;
}

function parseAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = attrText.length;
  while (i < len) {
    while (i < len && /\s/.test(attrText[i]!)) i += 1;
    const nameStart = i;
    while (i < len && /[A-Za-z0-9_:-]/.test(attrText[i]!)) i += 1;
    const name = attrText.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/.test(attrText[i]!)) i += 1;
    if (!name || i >= len || attrText[i] !== "=") {
      i += 1;
      continue;
    }
    i += 1;
    while (i < len && /\s/.test(attrText[i]!)) i += 1;
    if (i >= len) break;
    const quote = attrText[i];
    if (quote === '"' || quote === "'") {
      i += 1;
      const valStart = i;
      const valEnd = attrText.indexOf(quote, valStart);
      if (valEnd === -1) break;
      attrs[name] = decodeXmlEntities(attrText.slice(valStart, valEnd)).trim();
      i = valEnd + 1;
    } else {
      const valStart = i;
      while (i < len && !/\s/.test(attrText[i]!)) i += 1;
      attrs[name] = decodeXmlEntities(attrText.slice(valStart, i)).trim();
    }
  }
  return attrs;
}

interface XmlTagMatch {
  attrs: Record<string, string>;
  body: string;
}

/**
 * Linear-time XML element scanner (no nested backtracking regexes).
 * Handles case-insensitive tag names and `<![CDATA[...]]>` bodies safely.
 */
function findElements(xml: string, tagName: string): XmlTagMatch[] {
  const out: XmlTagMatch[] = [];
  const lower = xml.toLowerCase();
  const openToken = `<${tagName.toLowerCase()}`;
  const closeToken = `</${tagName.toLowerCase()}>`;
  let cursor = 0;

  while (cursor < xml.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start === -1) break;
    const afterName = start + openToken.length;
    const nextCh = lower[afterName];
    if (nextCh && nextCh !== ">" && nextCh !== "/" && !/\s/.test(nextCh)) {
      cursor = afterName;
      continue;
    }
    const openEnd = xml.indexOf(">", afterName);
    if (openEnd === -1) break;

    const rawAttrs = xml.slice(afterName, openEnd);
    const selfClosing = rawAttrs.trimEnd().endsWith("/");
    if (selfClosing) {
      out.push({
        attrs: parseAttributes(rawAttrs.trimEnd().slice(0, -1)),
        body: "",
      });
      cursor = openEnd + 1;
      continue;
    }

    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart === -1) break;

    out.push({
      attrs: parseAttributes(rawAttrs),
      body: xml.slice(openEnd + 1, closeStart),
    });
    cursor = closeStart + closeToken.length;
  }

  return out;
}

export function parseVastDurationSeconds(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(":");
  if (parts.length !== 3) return null;
  const hours = Number(parts[0]);
  const mins = Number(parts[1]);
  const secs = Number(parts[2]);
  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(mins) ||
    !Number.isFinite(secs) ||
    hours < 0 ||
    mins < 0 ||
    secs < 0
  ) {
    return null;
  }
  const total = hours * 3600 + mins * 60 + secs;
  return total > 0 && total <= 600 ? Math.round(total * 100) / 100 : null;
}

export function parseVastSkipOffsetSeconds(
  raw: string | null | undefined,
  durationSeconds: number | null,
): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("%")) {
    const pct = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(pct) || pct < 0 || pct > 100 || !durationSeconds) return null;
    return Math.round((durationSeconds * pct) / 100);
  }
  const parsed = parseVastDurationSeconds(trimmed);
  return parsed !== null ? Math.round(parsed) : null;
}

function emptyTracking(): VastTrackingEvents {
  return {
    start: [],
    firstQuartile: [],
    midpoint: [],
    thirdQuartile: [],
    complete: [],
    skip: [],
    mute: [],
    unmute: [],
    click: [],
  };
}

function pushUniqueUrl(list: string[], candidate: string | undefined, max: number): void {
  if (!candidate || list.length >= max || list.includes(candidate)) return;
  list.push(candidate);
}

interface ParsedVastLayer {
  wrapperUri: string | null;
  adTitle: string | null;
  durationSeconds: number | null;
  skipOffsetSeconds: number | null;
  clickThroughUrl: string | null;
  impressions: string[];
  tracking: VastTrackingEvents;
  mediaCandidates: Array<{
    url: string;
    type: "video/mp4" | "video/webm";
    width: number | null;
    height: number | null;
    bitrate: number | null;
  }>;
}

export function parseVastXmlLayer(xmlText: string): ParsedVastLayer {
  const cleaned = stripXmlComments(xmlText);
  const impressions: string[] = [];
  for (const el of findElements(cleaned, "Impression")) {
    const safe = sanitizePublicHttpsUrl(unwrapCdataAndTrim(el.body));
    pushUniqueUrl(impressions, safe, MAX_IMPRESSIONS);
  }

  const tracking = emptyTracking();
  for (const el of findElements(cleaned, "Tracking")) {
    const eventName = el.attrs.event;
    if (!eventName) continue;
    const matched = (
      [
        "start",
        "firstQuartile",
        "midpoint",
        "thirdQuartile",
        "complete",
        "skip",
        "mute",
        "unmute",
      ] as const
    ).find((k) => k.toLowerCase() === eventName.toLowerCase());
    if (!matched || !SUPPORTED_TRACKING_EVENTS.has(matched)) continue;
    const safe = sanitizePublicHttpsUrl(unwrapCdataAndTrim(el.body));
    pushUniqueUrl(tracking[matched], safe, MAX_TRACKING_PER_EVENT);
  }

  for (const el of findElements(cleaned, "ClickTracking")) {
    const safe = sanitizePublicHttpsUrl(unwrapCdataAndTrim(el.body));
    pushUniqueUrl(tracking.click, safe, MAX_TRACKING_PER_EVENT);
  }

  let clickThroughUrl: string | null = null;
  for (const el of findElements(cleaned, "ClickThrough")) {
    const safe = sanitizePublicHttpsUrl(unwrapCdataAndTrim(el.body));
    if (safe) {
      clickThroughUrl = safe;
      break;
    }
  }

  let wrapperUri: string | null = null;
  const wrapperBlocks = findElements(cleaned, "Wrapper");
  if (wrapperBlocks.length > 0) {
    for (const uriEl of findElements(wrapperBlocks[0]!.body, "VASTAdTagURI")) {
      const safe = sanitizePublicHttpsUrl(unwrapCdataAndTrim(uriEl.body));
      if (safe) {
        wrapperUri = safe;
        break;
      }
    }
  }

  const titleEl = findElements(cleaned, "AdTitle")[0];
  const rawTitle = titleEl ? unwrapCdataAndTrim(titleEl.body).replace(/\s+/g, " ").trim() : "";
  const adTitle = rawTitle ? rawTitle.slice(0, 80) : null;

  const durationEl = findElements(cleaned, "Duration")[0];
  const durationSeconds = parseVastDurationSeconds(
    durationEl ? unwrapCdataAndTrim(durationEl.body) : null,
  );

  const linearEl = findElements(cleaned, "Linear")[0];
  const skipOffsetSeconds = parseVastSkipOffsetSeconds(linearEl?.attrs.skipoffset, durationSeconds);

  const mediaCandidates: ParsedVastLayer["mediaCandidates"] = [];
  for (const el of findElements(cleaned, "MediaFile")) {
    // Strictly reject interactive VPAID/OMID scripts; only allow progressive native video.
    if (el.attrs.apiframework && el.attrs.apiframework.trim() !== "") {
      continue;
    }
    const delivery = (el.attrs.delivery ?? "progressive").toLowerCase();
    if (delivery !== "progressive") {
      continue;
    }
    const rawType = (el.attrs.type ?? "").toLowerCase().split(";")[0]!.trim();
    if (rawType !== "video/mp4" && rawType !== "video/webm") {
      continue;
    }
    const safeUrl = sanitizePublicHttpsUrl(unwrapCdataAndTrim(el.body));
    if (!safeUrl) continue;
    const w = Number.parseInt(el.attrs.width ?? "", 10);
    const h = Number.parseInt(el.attrs.height ?? "", 10);
    const br = Number.parseInt(el.attrs.bitrate ?? "", 10);
    mediaCandidates.push({
      url: safeUrl,
      type: rawType,
      width: Number.isFinite(w) && w > 0 ? w : null,
      height: Number.isFinite(h) && h > 0 ? h : null,
      bitrate: Number.isFinite(br) && br > 0 ? br : null,
    });
  }

  return {
    wrapperUri,
    adTitle,
    durationSeconds,
    skipOffsetSeconds,
    clickThroughUrl,
    impressions,
    tracking,
    mediaCandidates,
  };
}

function selectBestMediaCandidate(
  candidates: ParsedVastLayer["mediaCandidates"],
): ParsedVastLayer["mediaCandidates"][number] | null {
  if (candidates.length === 0) return null;
  const scored = candidates.map((c) => {
    let score = 0;
    // Prefer MP4 (universal Safari/iOS/Chromium support) over WebM
    if (c.type === "video/mp4") score += 100;
    // Prefer crisp 480p–720p creatives that start fast on mobile & desktop
    if (c.width !== null) {
      if (c.width >= 640 && c.width <= 1280) score += 40;
      else if (c.width > 1280 && c.width <= 1920) score += 25;
      else score += 10;
    }
    if (c.bitrate !== null) {
      if (c.bitrate >= 400 && c.bitrate <= 2500) score += 30;
      else if (c.bitrate > 2500 && c.bitrate <= 5000) score += 15;
    }
    return { c, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0]!.c;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  const lenHeader = res.headers.get("content-length");
  if (lenHeader) {
    const parsedLen = Number(lenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return null;
    }
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
    return null;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(buf);
}

export async function resolveVastTag(
  initialUrl: string,
  slot: VastSlot,
  fetchImpl: typeof fetch = fetch,
): Promise<VastResolveResult> {
  const safeInitial = sanitizePublicHttpsUrl(initialUrl);
  if (!safeInitial) {
    return { ok: false, slot, reason: "invalid_tag_url" };
  }

  const mergedImpressions: string[] = [];
  const mergedTracking = emptyTracking();
  let mergedClickThrough: string | null = null;
  let mergedTitle: string | null = null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VAST_FETCH_TIMEOUT_MS);

  try {
    let nextUrl: string | null = safeInitial;
    const visited = new Set<string>();

    for (let hop = 0; hop <= MAX_VAST_WRAPPER_HOPS && nextUrl; hop += 1) {
      if (visited.has(nextUrl)) {
        return { ok: false, slot, reason: "wrapper_loop" };
      }
      visited.add(nextUrl);

      const res: Response = await fetchImpl(nextUrl, {
        method: "GET",
        headers: {
          Accept: "application/xml, text/xml, */*;q=0.1",
          "User-Agent": "StreamKeeper-VAST/1.0",
        },
        redirect: "manual",
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        let safeLoc: string | undefined;
        if (loc) {
          try {
            safeLoc = sanitizePublicHttpsUrl(new URL(loc, nextUrl).toString());
          } catch {
            safeLoc = undefined;
          }
        }
        if (!safeLoc) {
          return { ok: false, slot, reason: "unsafe_redirect" };
        }
        nextUrl = safeLoc;
        continue;
      }

      if (!res.ok) {
        return { ok: false, slot, reason: `upstream_http_${res.status}` };
      }

      const xml = await readBoundedText(res, MAX_VAST_XML_BYTES);
      if (!xml) {
        return { ok: false, slot, reason: "empty_or_oversized_xml" };
      }

      const layer = parseVastXmlLayer(xml);
      for (const imp of layer.impressions) {
        pushUniqueUrl(mergedImpressions, imp, MAX_IMPRESSIONS);
      }
      for (const key of Object.keys(mergedTracking) as Array<keyof VastTrackingEvents>) {
        for (const u of layer.tracking[key]) {
          pushUniqueUrl(mergedTracking[key], u, MAX_TRACKING_PER_EVENT);
        }
      }
      if (!mergedClickThrough && layer.clickThroughUrl) {
        mergedClickThrough = layer.clickThroughUrl;
      }
      if (!mergedTitle && layer.adTitle) {
        mergedTitle = layer.adTitle;
      }

      const chosen = selectBestMediaCandidate(layer.mediaCandidates);
      if (chosen) {
        return {
          ok: true,
          slot,
          creative: {
            mediaUrl: chosen.url,
            mediaType: chosen.type,
            width: chosen.width,
            height: chosen.height,
            durationSeconds: layer.durationSeconds,
            skipOffsetSeconds: layer.skipOffsetSeconds,
            adTitle: layer.adTitle ?? mergedTitle,
            clickThroughUrl: layer.clickThroughUrl ?? mergedClickThrough,
            impressions: mergedImpressions,
            tracking: mergedTracking,
          },
        };
      }

      if (layer.wrapperUri) {
        nextUrl = layer.wrapperUri;
        continue;
      }

      return { ok: false, slot, reason: "no_fill" };
    }

    return { ok: false, slot, reason: "max_wrapper_hops" };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return { ok: false, slot, reason: isAbort ? "timeout" : "fetch_error" };
  } finally {
    clearTimeout(timer);
  }
}

export async function handleVastRequest(
  request: Request,
  url: URL,
  env: AdsEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const securityHeaders: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
  };

  if (request.method !== "GET") {
    return new Response(JSON.stringify({ ok: false, reason: "method_not_allowed" }), {
      status: 405,
      headers: { ...securityHeaders, Allow: "GET" },
    });
  }

  const rawSlot = (url.searchParams.get("slot") ?? "preroll").trim().toLowerCase();
  const slot: VastSlot = rawSlot === "midroll" ? "midroll" : "preroll";

  const playerCfg = resolvePlayerAdsConfig(env);
  if (!playerCfg || playerCfg.mode === "overlay") {
    return new Response(JSON.stringify({ ok: false, slot, reason: "vast_disabled" }), {
      status: 200,
      headers: securityHeaders,
    });
  }

  const tagUrl =
    slot === "midroll"
      ? (sanitizePublicHttpsUrl(env.ADS_VAST_MIDROLL_URL) ??
        sanitizePublicHttpsUrl(env.ADS_VAST_PREROLL_URL))
      : sanitizePublicHttpsUrl(env.ADS_VAST_PREROLL_URL);

  if (!tagUrl) {
    return new Response(JSON.stringify({ ok: false, slot, reason: "vast_unconfigured" }), {
      status: 200,
      headers: securityHeaders,
    });
  }

  const resolved = await resolveVastTag(tagUrl, slot, fetchImpl);
  return new Response(JSON.stringify(resolved), {
    status: 200,
    headers: securityHeaders,
  });
}
