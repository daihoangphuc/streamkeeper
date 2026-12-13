/**
 * Edge International SEO Engine for Cloudflare Workers.
 *
 * Capabilities:
 * - Canonical 301 redirects for `/en`, `/en/`, and trailing-slash or mixed-case locale URLs
 *   (`/JA/`, `/zh-CN/` -> `/ja`, `/zh-cn`).
 * - Dynamic multilingual `/sitemap.xml` with full `https://<host>` URLs and reciprocal
 *   `xhtml:link` hreflang alternates (`en`, `ja`, `ko`, `zh-Hans`, `zh-Hant`, `es`, `pt`,
 *   `ru`, `tr`, `ar`, `ms`, `x-default`).
 * - Dynamic `/robots.txt` with `Sitemap:` directive and private/admin route disallows.
 * - IndexNow verification key file (`/<SEO_INDEXNOW_KEY>.txt`) and Admin-only IndexNow
 *   submission proxy (`POST /bff/admin/seo/indexnow`) for Bing, Naver, Yandex & Seznam.
 * - Zero-CSP-weakening HTML enhancement on public indexable pages (`/`, `/ja`..`/ms`,
 *   `/privacy`, `/terms`): rewrites `<html lang dir>`, `<title>`, `<meta name="description">`,
 *   canonical, 12-tag hreflang cluster, Open Graph + 1200x630 PNG `og:image`, Twitter Card,
 *   optional Google Search Console verification tag, localized `<noscript>` semantic mirror,
 *   and CSP-hashed JSON-LD (`Organization` + `WebApplication` + `FAQPage` + `VideoObject`)
 *   while keeping `index.html`'s boot `<script>` byte-for-byte untouched.
 */
import {
  DEMO_VIDEO_YOUTUBE_ID,
  SEO_LOCALE_ENTRIES,
  type SeoLocaleEntry,
  resolveSeoLandingPath,
} from "./src/lib/seo-locales";

export interface SeoEnv {
  /** Optional Google Search Console HTML tag verification token (`content="..."`). */
  SEO_GOOGLE_VERIFICATION?: string;
  /** Optional IndexNow key (8-128 hex/alphanumeric/hyphen chars) for Bing/Naver/Yandex. */
  SEO_INDEXNOW_KEY?: string;
}

const INDEXNOW_KEY_RE = /^[A-Za-z0-9-]{8,128}$/;
const GSC_TOKEN_RE = /^[A-Za-z0-9._-]{8,128}$/;
const SITE_ORIGIN_FALLBACK = "https://streamkeeper.dpdns.org";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizeIndexNowKey(raw: string | undefined): string | null {
  const val = raw?.trim();
  return val && INDEXNOW_KEY_RE.test(val) ? val : null;
}

function sanitizeGscToken(raw: string | undefined): string | null {
  const val = raw?.trim();
  return val && GSC_TOKEN_RE.test(val) ? val : null;
}

async function sha256Base64(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  let bin = "";
  const bytes = new Uint8Array(digest);
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

/**
 * Append a single SHA-256 hash token to `script-src` without weakening CSP.
 */
export function appendScriptHashToCsp(cspHeader: string, base64Hash: string): string {
  if (!cspHeader || !base64Hash) return cspHeader;
  const token = `'sha256-${base64Hash}'`;
  return cspHeader.replace(/\bscript-src\s+([^;]+)/i, (match, sources: string) => {
    const parts = sources.trim().split(/\s+/);
    if (parts.includes(token)) return match;
    return `script-src ${sources.trim()} ${token}`;
  });
}

/**
 * Return a permanent 301 redirect for non-canonical locale URLs:
 * - `/en` or `/en/` -> `/`
 * - `/JA`, `/ja/`, `/zh-CN`, `/zh-tw/` -> `/ja`, `/zh-cn`, `/zh-tw`
 */
export function maybeRedirectCanonicalSeoPath(url: URL): Response | null {
  const rawPath = url.pathname;
  if (rawPath === "/en" || rawPath === "/en/" || rawPath === "/EN" || rawPath === "/EN/") {
    return new Response(null, {
      status: 301,
      headers: {
        Location: `${url.origin}/${url.search}`,
        "Cache-Control": "public, max-age=86400",
      },
    });
  }
  const entry = resolveSeoLandingPath(rawPath);
  if (entry && entry.path !== "/" && rawPath !== entry.path) {
    return new Response(null, {
      status: 301,
      headers: {
        Location: `${url.origin}${entry.path}${url.search}`,
        "Cache-Control": "public, max-age=86400",
      },
    });
  }
  return null;
}

/**
 * Build the complete list of public indexable international URLs for an origin.
 */
export function listPublicSeoUrls(origin: string): string[] {
  const base = origin.replace(/\/+$/, "") || SITE_ORIGIN_FALLBACK;
  return [...SEO_LOCALE_ENTRIES.map((e) => `${base}${e.path}`), `${base}/privacy`, `${base}/terms`];
}

/**
 * Generate a Google/Bing/Naver/Yandex compliant multilingual XML sitemap with
 * full absolute HTTPS URLs and reciprocal `xhtml:link` hreflang alternates.
 */
export function handleSitemapRequest(request: Request, url: URL): Response {
  const base = url.origin.replace(/\/+$/, "");
  const landingLinksXml = [
    ...SEO_LOCALE_ENTRIES.map(
      (alt) =>
        `    <xhtml:link rel="alternate" hreflang="${escapeXml(alt.hreflang)}" href="${escapeXml(`${base}${alt.path}`)}" />`,
    ),
    `    <xhtml:link rel="alternate" hreflang="x-default" href="${escapeXml(`${base}/`)}" />`,
  ].join("\n");

  const landingEntriesXml = SEO_LOCALE_ENTRIES.map(
    (entry) => `  <url>
    <loc>${escapeXml(`${base}${entry.path}`)}</loc>
${landingLinksXml}
    <changefreq>weekly</changefreq>
    <priority>${entry.path === "/" ? "1.0" : "0.9"}</priority>
  </url>`,
  ).join("\n");

  const legalEntriesXml = [
    { path: "/privacy", priority: "0.4" },
    { path: "/terms", priority: "0.4" },
  ]
    .map(
      (p) => `  <url>
    <loc>${escapeXml(`${base}${p.path}`)}</loc>
    <changefreq>monthly</changefreq>
    <priority>${p.priority}</priority>
  </url>`,
    )
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xhtml="http://www.w3.org/1999/xhtml">
${landingEntriesXml}
${legalEntriesXml}
</urlset>
`;

  return new Response(request.method === "HEAD" ? null : xml, {
    status: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * Serve dynamic `/robots.txt` referencing the exact origin sitemap and keeping
 * private workspace & admin endpoints unindexed.
 */
export function handleRobotsRequest(request: Request, url: URL): Response {
  const base = url.origin.replace(/\/+$/, "");
  const body = [
    "User-agent: *",
    "Allow: /",
    "Disallow: /api/",
    "Disallow: /bff/",
    "Disallow: /media/",
    "Disallow: /login",
    "Disallow: /dashboard",
    "Disallow: /revenue",
    "Disallow: /nodes",
    "Disallow: /proxies",
    "Disallow: /webhooks",
    "Disallow: /users",
    "Disallow: /guide",
    "Disallow: /system",
    "Disallow: /settings",
    "Disallow: /targets",
    "Disallow: /recordings",
    "Disallow: /discovery",
    "Disallow: /pricing",
    "",
    `Sitemap: ${base}/sitemap.xml`,
    "",
  ].join("\n");

  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * Serve `/<SEO_INDEXNOW_KEY>.txt` when `SEO_INDEXNOW_KEY` is configured so Bing,
 * Naver, Yandex, and Seznam can verify domain ownership for instant IndexNow pings.
 */
export function handleIndexNowKeyRequest(request: Request, url: URL, env: SeoEnv): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const key = sanitizeIndexNowKey(env.SEO_INDEXNOW_KEY);
  if (!key) return null;
  if (url.pathname !== `/${key}.txt`) return null;

  return new Response(request.method === "HEAD" ? null : key, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * Submit all public international URLs to IndexNow (`api.indexnow.org`).
 * Caller must verify Admin authorization before invoking.
 */
export async function submitIndexNowBatch(
  url: URL,
  env: SeoEnv,
): Promise<{ ok: boolean; status: number; submittedCount: number; detail: string }> {
  const key = sanitizeIndexNowKey(env.SEO_INDEXNOW_KEY);
  if (!key) {
    return {
      ok: false,
      status: 400,
      submittedCount: 0,
      detail: "SEO_INDEXNOW_KEY is not configured in Cloudflare Worker variables.",
    };
  }
  const urlList = listPublicSeoUrls(url.origin);
  const payload = {
    host: url.host,
    key,
    keyLocation: `${url.origin}/${key}.txt`,
    urlList,
  };
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(10_000)
      : undefined;
  try {
    const res = await fetch("https://api.indexnow.org/indexnow", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      signal,
    });
    const ok = res.status === 200 || res.status === 202;
    return {
      ok,
      status: res.status,
      submittedCount: ok ? urlList.length : 0,
      detail: ok
        ? `Submitted ${urlList.length} multilingual URLs to IndexNow (Bing, Naver, Yandex, Seznam).`
        : `IndexNow returned HTTP ${res.status}.`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      submittedCount: 0,
      detail: `IndexNow network error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function buildLandingJsonLd(entry: SeoLocaleEntry, origin: string): string {
  const base = origin.replace(/\/+$/, "");
  const pageUrl = `${base}${entry.path}`;
  const ogImageUrl = `${base}/og-card.png`;
  const graph = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": `${base}/#organization`,
        name: "StreamKeeper",
        url: `${base}/`,
        logo: {
          "@type": "ImageObject",
          url: `${base}/logo-icon.svg`,
        },
      },
      {
        "@type": "WebApplication",
        "@id": `${pageUrl}#app`,
        name: "StreamKeeper",
        url: pageUrl,
        inLanguage: entry.hreflang,
        description: entry.description,
        applicationCategory: "MultimediaApplication",
        operatingSystem: "Web",
        browserRequirements: "Requires JavaScript. Modern HTML5 browser.",
        image: ogImageUrl,
        isAccessibleForFree: true,
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
          availability: "https://schema.org/InStock",
        },
        publisher: {
          "@id": `${base}/#organization`,
        },
      },
      {
        "@type": "FAQPage",
        "@id": `${pageUrl}#faq`,
        inLanguage: entry.hreflang,
        mainEntity: entry.faqs.map((item) => ({
          "@type": "Question",
          name: item.q,
          acceptedAnswer: {
            "@type": "Answer",
            text: item.a,
          },
        })),
      },
      {
        "@type": "VideoObject",
        "@id": `${pageUrl}#demo-video`,
        name: entry.demoVideoHeading,
        description: entry.description,
        thumbnailUrl: [
          ogImageUrl,
          `https://i.ytimg.com/vi/${DEMO_VIDEO_YOUTUBE_ID}/maxresdefault.jpg`,
        ],
        uploadDate: "2026-12-13T00:00:00Z",
        duration: "PT41S",
        contentUrl: `https://youtu.be/${DEMO_VIDEO_YOUTUBE_ID}`,
        embedUrl: `https://www.youtube-nocookie.com/embed/${DEMO_VIDEO_YOUTUBE_ID}`,
        inLanguage: entry.hreflang,
        publisher: {
          "@id": `${base}/#organization`,
        },
      },
    ],
  };
  // Prevent `</script>` breakout inside JSON-LD data blocks.
  return JSON.stringify(graph).replace(/</g, "\\u003c");
}

function buildLandingNoscriptMirror(entry: SeoLocaleEntry, origin: string): string {
  const base = origin.replace(/\/+$/, "");
  const faqHtml = entry.faqs
    .map((f) => `<article><h3>${escapeHtml(f.q)}</h3><p>${escapeHtml(f.a)}</p></article>`)
    .join("");
  const langLinksHtml = SEO_LOCALE_ENTRIES.map(
    (loc) =>
      `<a href="${escapeHtml(`${base}${loc.path}`)}" hreflang="${escapeHtml(loc.hreflang)}">${escapeHtml(loc.nativeName)}</a>`,
  ).join(" · ");
  const demoVideoHtml = `<section><h2>${escapeHtml(entry.demoVideoHeading)}</h2><p>${escapeHtml(entry.demoVideoSubtitle)} <a href="https://youtu.be/${DEMO_VIDEO_YOUTUBE_ID}">${escapeHtml(entry.demoVideoWatchOnYoutube)}</a></p></section>`;
  return `<noscript><main lang="${escapeHtml(entry.lang)}" dir="${entry.dir}" style="max-width:960px;margin:0 auto;padding:32px 20px;font-family:system-ui,sans-serif;line-height:1.6"><h1>${escapeHtml(entry.title)}</h1><p>${escapeHtml(entry.description)}</p>${demoVideoHtml}<section><h2>${escapeHtml(entry.faqHeading)}</h2>${faqHtml}</section><nav aria-label="Languages">${langLinksHtml}</nav></main></noscript>`;
}

type StaticLegalSeo = {
  path: "/privacy" | "/terms";
  title: string;
  description: string;
};

const LEGAL_SEO_MAP: Record<string, StaticLegalSeo> = {
  "/privacy": {
    path: "/privacy",
    title: "Privacy Policy — StreamKeeper",
    description:
      "Learn how StreamKeeper handles Google sign-in, private livestream archives, cookie preferences, and GDPR/CCPA data rights.",
  },
  "/terms": {
    path: "/terms",
    title: "Terms of Service — StreamKeeper",
    description:
      "Read StreamKeeper's Terms of Service covering free 7-day check-in recording access, acceptable use, and intellectual property compliance.",
  },
};

/**
 * Enhance public SPA HTML responses at Cloudflare Edge with localized `<html lang dir>`,
 * `<title>`, `<meta name="description">`, canonical, reciprocal 12-tag `hreflang`,
 * Open Graph + 1200x630 PNG `og:image`, Twitter Card, optional GSC tag, `<noscript>` mirror,
 * and CSP-SHA256-whitelisted JSON-LD structured data.
 */
export async function enhancePublicSeoHtmlResponse(
  response: Response,
  url: URL,
  env: SeoEnv,
): Promise<Response> {
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (response.status !== 200 || !contentType.includes("text/html")) {
    return response;
  }

  const cleanPath =
    url.pathname.length > 1 && url.pathname.endsWith("/")
      ? url.pathname.slice(0, -1)
      : url.pathname;
  const landingEntry = resolveSeoLandingPath(cleanPath);
  const legalEntry = !landingEntry ? LEGAL_SEO_MAP[cleanPath] : undefined;
  if (!landingEntry && !legalEntry) {
    // Prevent search engines from indexing private workspace pages, login, or unknown SPA 404 paths.
    const noindexHeaders = new Headers(response.headers);
    if (!noindexHeaders.has("x-robots-tag")) {
      noindexHeaders.set("X-Robots-Tag", "noindex, nofollow");
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: noindexHeaders,
    });
  }

  const base = url.origin.replace(/\/+$/, "");
  const gscToken = sanitizeGscToken(env.SEO_GOOGLE_VERIFICATION);
  const ogImageUrl = `${base}/og-card.png`;

  let html = await response.text();
  const nextHeaders = new Headers(response.headers);
  let jsonLdHash: string | null = null;

  if (landingEntry) {
    const canonicalUrl = `${base}${landingEntry.path}`;
    const jsonLd = buildLandingJsonLd(landingEntry, base);
    jsonLdHash = await sha256Base64(jsonLd);

    html = html.replace(
      /<html\s+lang="[^"]*"\s+dir="[^"]*">/i,
      `<html lang="${escapeHtml(landingEntry.lang)}" dir="${landingEntry.dir}">`,
    );
    html = html.replace(
      /<title>[\s\S]*?<\/title>/i,
      `<title>${escapeHtml(landingEntry.title)}</title>`,
    );
    html = html.replace(
      /<meta\s+name="description"[\s\S]*?\/>/i,
      `<meta name="description" content="${escapeHtml(landingEntry.description)}" />`,
    );
    html = html.replace(
      /<meta\s+property="og:title"[\s\S]*?\/>/i,
      `<meta property="og:title" content="${escapeHtml(landingEntry.title)}" />`,
    );
    html = html.replace(
      /<meta\s+property="og:description"[\s\S]*?\/>/i,
      `<meta property="og:description" content="${escapeHtml(landingEntry.description)}" />`,
    );

    const hreflangTags = [
      ...SEO_LOCALE_ENTRIES.map(
        (alt) =>
          `<link rel="alternate" hreflang="${escapeHtml(alt.hreflang)}" href="${escapeHtml(`${base}${alt.path}`)}" />`,
      ),
      `<link rel="alternate" hreflang="x-default" href="${escapeHtml(`${base}/`)}" />`,
    ];

    const ogAltLocales = SEO_LOCALE_ENTRIES.filter((a) => a.lang !== landingEntry.lang).map(
      (a) => `<meta property="og:locale:alternate" content="${escapeHtml(a.ogLocale)}" />`,
    );

    const headExtras = [
      `<link rel="canonical" href="${escapeHtml(canonicalUrl)}" />`,
      ...hreflangTags,
      `<meta property="og:url" content="${escapeHtml(canonicalUrl)}" />`,
      `<meta property="og:site_name" content="StreamKeeper" />`,
      `<meta property="og:locale" content="${escapeHtml(landingEntry.ogLocale)}" />`,
      ...ogAltLocales,
      `<meta property="og:image" content="${escapeHtml(ogImageUrl)}" />`,
      `<meta property="og:image:type" content="image/png" />`,
      `<meta property="og:image:width" content="1200" />`,
      `<meta property="og:image:height" content="630" />`,
      `<meta property="og:image:alt" content="${escapeHtml(landingEntry.ogImageAlt)}" />`,
      `<meta name="twitter:title" content="${escapeHtml(landingEntry.title)}" />`,
      `<meta name="twitter:description" content="${escapeHtml(landingEntry.description)}" />`,
      `<meta name="twitter:image" content="${escapeHtml(ogImageUrl)}" />`,
      ...(gscToken
        ? [`<meta name="google-site-verification" content="${escapeHtml(gscToken)}" />`]
        : []),
      `<script type="application/ld+json">${jsonLd}</script>`,
    ].join("\n    ");

    html = html.replace(/<\/head>/i, `    ${headExtras}\n  </head>`);
    html = html.replace(
      /<\/body>/i,
      `${buildLandingNoscriptMirror(landingEntry, base)}\n  </body>`,
    );
    nextHeaders.set("Content-Language", landingEntry.hreflang);
  } else if (legalEntry) {
    const canonicalUrl = `${base}${legalEntry.path}`;
    html = html.replace(
      /<title>[\s\S]*?<\/title>/i,
      `<title>${escapeHtml(legalEntry.title)}</title>`,
    );
    html = html.replace(
      /<meta\s+name="description"[\s\S]*?\/>/i,
      `<meta name="description" content="${escapeHtml(legalEntry.description)}" />`,
    );
    html = html.replace(
      /<meta\s+property="og:title"[\s\S]*?\/>/i,
      `<meta property="og:title" content="${escapeHtml(legalEntry.title)}" />`,
    );
    html = html.replace(
      /<meta\s+property="og:description"[\s\S]*?\/>/i,
      `<meta property="og:description" content="${escapeHtml(legalEntry.description)}" />`,
    );
    const legalExtras = [
      `<link rel="canonical" href="${escapeHtml(canonicalUrl)}" />`,
      `<meta property="og:url" content="${escapeHtml(canonicalUrl)}" />`,
      `<meta property="og:site_name" content="StreamKeeper" />`,
      `<meta property="og:image" content="${escapeHtml(ogImageUrl)}" />`,
      ...(gscToken
        ? [`<meta name="google-site-verification" content="${escapeHtml(gscToken)}" />`]
        : []),
    ].join("\n    ");
    html = html.replace(/<\/head>/i, `    ${legalExtras}\n  </head>`);
  }

  if (jsonLdHash) {
    const existingCsp = nextHeaders.get("content-security-policy");
    if (existingCsp) {
      nextHeaders.set("Content-Security-Policy", appendScriptHashToCsp(existingCsp, jsonLdHash));
    }
  }
  nextHeaders.delete("content-length");

  return new Response(html, {
    status: response.status,
    statusText: response.statusText,
    headers: nextHeaders,
  });
}
