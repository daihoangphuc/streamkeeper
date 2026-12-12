# International SEO & Discovery Guide (StreamKeeper)

StreamKeeper uses a unified **Cloudflare Edge + React International SEO** architecture covering all **11 international languages** (`en`, `ja`, `ko`, `zh-CN`, `zh-TW`, `es`, `pt`, `ru`, `tr`, `ar` RTL, `ms`).

## 1. What Runs Automatically at Cloudflare Edge (`worker-seo.ts`)

- **Clean localized URLs:** `/` (EN + `x-default`), `/ja`, `/ko`, `/zh-cn`, `/zh-tw`, `/es`, `/pt`, `/ru`, `/tr`, `/ar`, `/ms`, plus `/privacy` and `/terms`.
- **Canonical 301 redirects:** `/en`, `/en/`, trailing slashes (`/ja/`), and mixed-case variants (`/JA`, `/zh-CN`) permanently redirect (`301`) to their canonical URL.
- **Dynamic `/sitemap.xml`:** Origin-aware absolute `https://<host>` URLs with reciprocal 12-tag `xhtml:link` `hreflang` clusters (adapts automatically if you upgrade from `.dpdns.org` to a custom `.com` domain).
- **Dynamic `/robots.txt`:** Declares `Sitemap: https://<host>/sitemap.xml` and disallows private workspace/admin routes (`/dashboard`, `/revenue`, `/targets`, `/recordings`, `/discovery`, `/login`, `/pricing`, `/api/`, `/bff/`, `/media/`).
- **CSP-Safe Structured Data:** Injects `Organization`, `WebApplication`, and `FAQPage` JSON-LD (100% parity with the visible FAQ accordion on the landing page) and appends the exact SHA-256 hash to `Content-Security-Policy` `script-src` without weakening CSP or modifying `index.html`'s inline boot script.
- **Zero Soft-404 / Private Indexing:** Non-public SPA HTML routes carry `X-Robots-Tag: noindex, nofollow`, and unknown `/<slug>` routes return `notFound()`.
- **Social Preview Card:** Static 1200×630 PNG at `/og-card.png` wired into `og:image` and `twitter:image`.

## 2. Cloudflare Worker Variables (Optional, Zero-Redeploy Activation)

Configure in **Cloudflare Dashboard → Workers & Pages → `streamkeeper-console` → Settings → Variables and Secrets**:

| Variable | Type | Value / Purpose |
| --- | --- | --- |
| `SEO_GOOGLE_VERIFICATION` | Variable | Google Search Console HTML-tag token (only the `content="..."` value). Injected as `<meta name="google-site-verification" ...>` on public pages. |
| `SEO_INDEXNOW_KEY` | Variable | Any 32-character hex/alphanumeric string you generate (e.g. `openssl rand -hex 16`). Auto-serves `/<key>.txt` and activates **Ping IndexNow (11 Locales)** in Admin `/revenue`. |

## 3. Search Engine Onboarding Checklist

1. **Google Search Console (Global + JP/KR/EU/LatAm/MENA)**
   - Add a **URL-prefix** property: `https://streamkeeper.dpdns.org` (or your custom `.com` domain).
   - Choose **HTML tag** verification, copy the `content="..."` token into `SEO_GOOGLE_VERIFICATION` on Cloudflare, save, and click **Verify**.
   - Open **Sitemaps** → submit `sitemap.xml`.
   - Use **URL Inspection** to test `/` and `/ja` once to confirm green indexing and valid `hreflang` + `FAQPage` / `WebApplication` JSON-LD.

2. **Bing Webmaster Tools + IndexNow (Covers Bing, DuckDuckGo, Yahoo JP/Global, Naver, Yandex)**
   - Set `SEO_INDEXNOW_KEY` on Cloudflare.
   - Verify `https://<your-domain>/<SEO_INDEXNOW_KEY>.txt` returns the key.
   - Open Admin `/revenue` → click **Ping IndexNow (11 Locales)** to immediately push all 13 public URLs to Bing, Naver, Yandex, and Seznam.
   - Sign in to [Bing Webmaster Tools](https://www.bing.com/webmasters) → **Import from Google Search Console** (1-click sync).

3. **Regional High-CPM Search Engines (Optional Booster)**
   - **Naver Search Advisor (Korea — `/ko`):** https://searchadvisor.naver.com/ → register site and submit `/sitemap.xml`.
   - **Yandex Webmaster (CIS — `/ru`):** https://webmaster.yandex.com/ → verify and submit `/sitemap.xml`.

## 4. Subdomain (`.dpdns.org`) vs Dedicated `.com` Domain

- `https://streamkeeper.dpdns.org` is fully supported by Google Search Console (URL-prefix), Bing, and IndexNow.
- Shared free subdomains have stricter Google spam/trust thresholds and do not allow Domain-level DNS properties in GSC.
- Once Adsterra revenue covers `~$10/year`, attaching a dedicated `.com` domain on Cloudflare Registrar (with a `301` redirect from `streamkeeper.dpdns.org/*` → `https://<your-domain>.com/$1`) will significantly accelerate Google rankings while keeping all Edge SEO code working automatically with zero code changes.
