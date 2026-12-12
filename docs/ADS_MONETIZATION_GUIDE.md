# StreamKeeper — Ad-Supported Free Monetization Guide (`streamkeeper.dpdns.org`)

StreamKeeper is configured to run **100% free for end users** (`BILLING_MODE="hidden"`, no paid subscriptions or checkout) while generating sustainable revenue via **isolated, theme-matched, privacy-compliant display & native ads** paired with a **7-day free active check-in renewal** loop.

---

## 1. How the Architecture Works

1. **Free 7-Day Active Check-in Renewal (No Dead-End Lockout):**
   - Regular accounts operate on a 7-day active window (`FREE_TRIAL_ENFORCED=true`, `FREE_MAX_TARGETS=2`, MP4 export included) so abandoned accounts never consume server capacity indefinitely (`EXPIRED_TRIAL_PURGE_DAYS=30`).
   - Within the last **3 days** before expiry (or anytime after expiry), users see a **Renew Free (+7d)** button in the top bar, account menu, Add Channel dialog, and Export button.
   - Confirming calls `POST /api/v1/users/me/renew-free`, resets access to `now + 7 days` (no infinite stacking), and **automatically resumes** up to 2 channels that were paused on expiry.
   - Dialog ad slots include an explicit divider and generous spacing (`>= 24px`) above action buttons plus neutral wait copy (`Please wait (5s)…`) to prevent accidental clicks and stay 100% compliant with ad-network anti-incentive policies.

2. **Geo-Aware Privacy Waterfall (GDPR in EEA/UK/CH + Instant Monetization Elsewhere):**
   - Cloudflare Edge inspects `request.cf.country` and returns `ads.requiresConsent` via `/bff/session`:
     - **EEA / UK / Switzerland (32 countries) or unknown geo:** `requiresConsent: true` — displays the non-blocking bottom **Ad preferences** bar and waits for explicit opt-in (`"Accept ad cookies"`) before loading cookie-based Adsterra units (falling back to cookie-free A-ADS or your First-Party Sponsor card meanwhile).
     - **All non-EEA regions (US, CA, AU, JP, KR, SG, MY, BR, MX, TR, etc.):** `requiresConsent: false` — loads Adsterra **immediately on the first page view** while keeping the footer **Ad preferences** link available for CCPA-compliant opt-out at any time.
     - Optional override: set `ADS_FORCE_CONSENT=true` to require explicit opt-in globally.

3. **Zero-XSS Isolation & Optional Cross-Origin IAB SafeFrame (`ADS_FRAME_ORIGIN`):**
   - Third-party ad scripts **never** run inside the main React app and **never** weaken `public/_headers`'s SHA-256 `Content-Security-Policy`.
   - `/bff/ad-frame` serves a dedicated minimal HTML document with:
     - Theme-synced `<meta name="color-scheme" content="dark|light">` and `:root { color-scheme }` so browsers never paint a stark white canvas behind dark-mode iframes.
     - Ad-compatible isolated CSP (`script-src 'unsafe-inline' 'unsafe-eval' https:` without conflicting `'nonce-...'`, `frame-src https: blob: data: about:`) and `Referrer-Policy: origin` so Adsterra `document.write` loaders render cleanly.
   - **Recommended Production Mode — Cross-Origin IAB SafeFrame (`ADS_FRAME_ORIGIN=https://ads.streamkeeper.dpdns.org`):**
     - Attach `ads.streamkeeper.dpdns.org` as a second Custom Domain (`$0`) on the same `streamkeeper-console` Cloudflare Worker.
     - The Worker automatically locks `ads.streamkeeper.dpdns.org` down to `/bff/ad-frame` ONLY (every other path returns `404`), omits `X-Frame-Options`, sets `frame-ancestors 'self' https://streamkeeper.dpdns.org`, and dynamically appends `https://ads.streamkeeper.dpdns.org` to `frame-src` on main SPA HTML responses.
     - `<AdSlot>` verifies strict cross-origin separation (`isVerifiedCrossOriginSafeFrame`) before granting `allow-same-origin` inside its sandbox. Because `__Host-sk_session` cookies are strictly host-only and browser SOP isolates origins, Adsterra gets a real non-null origin, cookies, and full viewability telemetry with **zero** access to StreamKeeper user sessions or DOM.

4. **High-Viewability, Non-Intrusive Placements (Zero Video Interference):**
   - `recordings_top`: Above the recordings grid/table on `/recordings` (immediate above-the-fold viewability).
   - `recordings_bottom`: Renders **only** if a distinct Adsterra **Native Banner** (`ADS_ADSTERRA_NATIVE_URL`) is configured (never duplicates identical banner zone keys on one page).
   - `player_below`: Below the video metadata panel on `/recordings/$id` (prefers Native Banner when set, else Banner/Mobile; never overlays video).
   - `targets_bottom`: Directly below the 0–2 channel watchlist on `/targets` (above-the-fold).
   - `discovery_bottom`: Below the search box/results on `/discovery` (above-the-fold).
   - `home_mid`: Single clean slot mid-page on `/` (below hero so LCP stays pristine).
   - `action_gate`: 300×250 slot inside **Renew Free (+7d)** and **MP4 Export** dialogs (5-minute session cooldown).
   - Ads are automatically hidden on `/login`, `/privacy`, `/terms`, and all Admin Console pages.

---

## 2. Plug-and-Play Setup in Cloudflare Workers Dashboard

Go to **Cloudflare Dashboard → Workers & Pages → `streamkeeper-console` → Settings → Variables and Secrets** and configure plain-text variables (takes effect immediately without rebuilding):

### Core Adsterra Variables (Clean Banners + Optional Native Banner)

| Variable | Example Value | Purpose |
| --- | --- | --- |
| `ADS_ENABLED` | `true` | Master kill-switch (`false` instantly disables all ad slots & gates). |
| `ADS_ADSTERRA_HOST` | `bicea.org/22` | Host (and optional path prefix) from your Adsterra `<script src="...">` snippet. |
| `ADS_ADSTERRA_BANNER_KEY` | `<key>` or `https://bicea.org/22/<key>` | Adsterra 728×90 Leaderboard zone key or full HTTPS script URL. |
| `ADS_ADSTERRA_MOBILE_KEY` | `<key>` or `https://bicea.org/22/<key>` | Adsterra 320×50 Mobile Banner zone key or full HTTPS script URL. |
| `ADS_ADSTERRA_RECT_KEY` | `<key>` or `https://bicea.org/22/<key>` | Adsterra 300×250 Medium Rectangle zone key or full HTTPS script URL. |
| `ADS_ADSTERRA_NATIVE_URL` | `https://pl123456.effectivegatecpm.com/<hash>/invoke.js` | Optional Adsterra **Native Banner** full HTTPS `<script src="...">` URL (clean card grid, typically 2–3× higher eCPM than static banners). |
| `ADS_ADSTERRA_NATIVE_CONTAINER_ID` | `container-<hash>` | Optional explicit container `<div>` ID for Native Banner (auto-derived from URL hash when omitted). |
| `ADS_RENEW_GATE_SECONDS` | `5` | Wait seconds (`0`–`15`) in Free Renewal dialog when an ad is active. |
| `ADS_EXPORT_GATE_SECONDS` | `5` | Wait seconds (`0`–`15`) before Free MP4 Export (`0` disables export gate). |

### Recommended: Cross-Origin IAB SafeFrame (`$0` on Cloudflare Workers)

1. In **Cloudflare Dashboard → Workers & Pages → `streamkeeper-console` → Settings → Domains & Routes → Add → Custom Domain**, add: `ads.streamkeeper.dpdns.org`.
2. In **Adsterra Dashboard → Websites → Add Website**, add `https://ads.streamkeeper.dpdns.org` (Category: `Social`, Adult ads: **OFF**) so Adsterra authorizes the SafeFrame origin referrer.
3. Add this Worker variable in Cloudflare Dashboard:

| Variable | Example Value | Purpose |
| --- | --- | --- |
| `ADS_FRAME_ORIGIN` | `https://ads.streamkeeper.dpdns.org` | Enables cross-origin SafeFrame isolation + `allow-same-origin` for real cookies & impression counting. |
| `ADS_PARENT_ORIGIN` | `https://streamkeeper.dpdns.org` | Optional explicit parent origin for `frame-ancestors` (auto-derived when `ADS_FRAME_ORIGIN` uses `ads.<domain>`). |

### Optional: First-Party Sponsor / Affiliate Fallback (Zero Cookies, Immune to AdBlock)

| Variable | Example Value | Purpose |
| --- | --- | --- |
| `ADS_SPONSOR_URL` | `https://partner.example.com/?ref=streamkeeper` | HTTPS affiliate/sponsor destination URL. |
| `ADS_SPONSOR_TITLE` | `Fast EU Cloud Storage for Video Archives` | Card headline (max 80 chars). |
| `ADS_SPONSOR_DESC` | `Back up your exported MP4 streams with 10 GB free storage.` | Short description (max 160 chars). |
| `ADS_SPONSOR_CTA` | `Try free` | Button label (max 32 chars). |
| `ADS_SPONSOR_BADGE` | `Partner` | Optional badge label (max 24 chars). |

### Optional: Dynamic `/ads.txt`

If your ad network provides `ads.txt` lines, set:
- `ADS_TXT` = `example-network.com, pub-12345, DIRECT, f08c47fec0942fa0` (use `\n` for multiple lines).

---

## 3. Payout & Account Safety Checklist (Adsterra)

1. **Configure Payout Details Early:** In Adsterra Dashboard → **Profile → Payout Information**, select your preferred rail (e.g., **PayPal via Hyperwallet** min `$25–$50`, **Local Bank** min `$25–$50`, or **USDT TRC20** min `$100`). Payouts run automatically twice monthly (NET15: 1st–2nd and 16th–17th); avoid editing payout info right before payout dates.
2. **Never Generate Invalid Traffic (IVT):**
   - **Never click your own ads.**
   - **Never spam refreshes over VPNs/proxies** to watch stats move — automated anti-fraud filters zero out VPN/repeated traffic and can suspend accounts before payout.
   - Use your Admin account for daily operation (ads are automatically hidden for Admins).
3. **Verify Live Once After Deploy:**
   - Open an incognito browser **with AdBlock disabled** on a non-VN IP and sign in to a regular user account.
   - Check `GET /bff/session`: confirm `ads.enabled === true`, `ads.requiresConsent` reflects your IP's region, and raw zone keys are never exposed.
   - Check `GET /bff/ad-frame?provider=adsterra&format=banner&theme=dark`: confirm HTTP `200`, dark transparent background (no white flash), and banner rendering without CSP errors in DevTools Console.
