# StreamKeeper — Ad-Supported Free Monetization Guide (`streamkeeper.dpdns.org`)

StreamKeeper is configured to run **100% free for end users** (`BILLING_MODE="hidden"`, no paid subscriptions or checkout) while generating sustainable revenue via **sandboxed, privacy-respecting display ads** paired with a **7-day free active check-in renewal** loop.

---

## 1. How the Architecture Works

1. **Free 7-Day Active Check-in Renewal (No Dead-End Lockout):**
   - Regular accounts still operate on a 7-day active window (`FREE_TRIAL_ENFORCED=true`, `FREE_MAX_TARGETS=2`, MP4 export included) so abandoned accounts never consume server capacity indefinitely (`EXPIRED_TRIAL_PURGE_DAYS=30`).
   - Within the last **3 days** before expiry (or anytime after expiry), users see a **Renew Free (+7d)** button in the top bar, account menu, Add Channel dialog, and Export button.
   - Clicking renew opens a transparent check-in dialog (`FreeRenewalDialog`) containing a 300×250 ad slot and a short countdown (default 5s when an ad is configured; 0s when ads are off). Confirming calls `POST /api/v1/users/me/renew-free`, resets access to `now + 7 days` (no infinite stacking), and **automatically resumes** up to 2 channels that were paused on expiry.

2. **Dual-Stack Ad Waterfall (Optimized for `.dpdns.org` + EU GDPR):**
   - Because `streamkeeper.dpdns.org` is a free subdomain, Google AdSense rarely approves it, while **A-ADS** and **Adsterra** approve `.dpdns.org` quickly and monetize global video-tool traffic well.
   - **Cookie-free default (EU/France compliant):** Visitors whose ad consent is unset or set to `"Cookie-free ads only"` see **A-ADS** (zero tracking cookies, zero third-party JS on the main app) or your optional **Sponsor/Affiliate card**.
   - **Standard ad cookies (Highest CPM):** Visitors who accept ad cookies on the non-blocking bottom preference bar (or in *Account → Privacy & My Data*) automatically upgrade to **Adsterra banners** (`728x90` desktop / `320x50` mobile / `300x250` dialogs).
   - **Zero-XSS Sandbox Isolation:** Adsterra scripts **never** run inside the main React app and **never** weaken the main SPA's SHA-256 `Content-Security-Policy`. Instead, Cloudflare Worker serves `/bff/ad-frame?provider=adsterra&format=...` with a per-request CSP nonce, and `<AdSlot>` embeds it in an opaque-origin `<iframe sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox">` (omitting `allow-same-origin` and `allow-top-navigation`), so third-party ad scripts cannot touch cookies, storage, DOM, or hijack video playback.

3. **Non-Intrusive Placements (Zero CLS, Zero Video Interference):**
   - `player_below`: Below the video metadata panel on `/recordings/$id` (never overlays the player).
   - `recordings_bottom`: Below the recordings grid/table on `/recordings`.
   - `targets_bottom`: Below the channel watchlist on `/targets`.
   - `discovery_bottom`: Below search results on `/discovery`.
   - `action_gate`: 300×250 slot inside the **Renew Free (+7d)** dialog and optional short **MP4 Export** support gate (with a 5-minute cooldown per session).
   - Ads are automatically hidden on `/login`, `/privacy`, `/terms`, and all Admin Console pages.

---

## 2. Plug-and-Play Setup in Cloudflare Workers Dashboard

Go to **Cloudflare Dashboard → Workers & Pages → `streamkeeper-console` → Settings → Variables and Secrets** and add plain-text variables (no rebuild required — changes take effect immediately!).

### Recommended Setup (A-ADS + Adsterra Dual-Stack)

| Variable | Example Value | Purpose |
| --- | --- | --- |
| `ADS_ENABLED` | `true` | Master kill-switch (`false` instantly disables all ad slots & gates). |
| `ADS_AADS_BANNER_ID` | `2345678` | A-ADS numeric ad unit ID for horizontal banners (`728x90` / `320x50`, cookie-free). |
| `ADS_AADS_RECT_ID` | `2345679` | A-ADS numeric ad unit ID for `300x250` dialog slots (cookie-free). |
| `ADS_ADSTERRA_HOST` | `bicea.org/22` or `www.highperformanceformat.com` | Host (and optional path prefix like `bicea.org/22`) from your Adsterra `<script src="...">` snippet. Leave blank if you paste full HTTPS script URLs directly into `ADS_ADSTERRA_*_KEY`. |
| `ADS_ADSTERRA_BANNER_KEY` | `https://bicea.org/22/<key>` or `<key>` | Adsterra 728×90 Leaderboard full script `src` URL or zone `key`. |
| `ADS_ADSTERRA_MOBILE_KEY` | `https://bicea.org/22/<key>` or `<key>` | Adsterra 320×50 Mobile Banner full script `src` URL or zone `key`. |
| `ADS_ADSTERRA_RECT_KEY` | `https://bicea.org/22/<key>` or `<key>` | Adsterra 300×250 Medium Rectangle full script `src` URL or zone `key`. |
| `ADS_RENEW_GATE_SECONDS` | `5` | Countdown seconds (`0`–`15`) in Free Renewal dialog when an ad is active. |
| `ADS_EXPORT_GATE_SECONDS` | `5` | Countdown seconds (`0`–`15`) before Free MP4 Export (`0` disables export gate). |

> **Tip for Adsterra:** Only create **Banner (728×90, 320×50, 300×250)** zones. Do **not** enable Popunder, Direct Link redirects, or Social Bar — keeping the experience clean drives higher return visits and 7-day check-ins.

### Optional: First-Party Sponsor / Affiliate Fallback Card (Zero Cookies)

Use this alone (to monetize VPN / Cloud Storage / VPS affiliate offers from Day 1) or as a clean fallback alongside A-ADS/Adsterra:

| Variable | Example Value |
| --- | --- |
| `ADS_SPONSOR_URL` | `https://partner.example.com/?ref=streamkeeper` |
| `ADS_SPONSOR_TITLE` | `Fast EU Cloud Storage for Video Archives` |
| `ADS_SPONSOR_DESC` | `Back up your exported MP4 streams with 10 GB free storage.` |
| `ADS_SPONSOR_CTA` | `Try free` |
| `ADS_SPONSOR_BADGE` | `Partner` |

### Optional: Dynamic `/ads.txt`

If a network requests an `ads.txt` entry, set:

- `ADS_TXT` = `example-network.com, pub-12345, DIRECT, f08c47fec0942fa0` (use `\n` for multiple lines).

Cloudflare Worker serves `https://streamkeeper.dpdns.org/ads.txt` automatically with `text/plain; charset=utf-8` and `Cache-Control: public, max-age=3600`.

---

## 3. Backend Environment Variables (VPS `.env`)

Defaults are already optimized for ad-supported free operation:

```dotenv
BILLING_MODE=hidden
FREE_TRIAL_ENFORCED=true
FREE_MAX_TARGETS=2
FREE_CHECKIN_ENABLED=true
FREE_CHECKIN_DAYS=7
FREE_CHECKIN_WINDOW_DAYS=3
EXPIRED_TRIAL_PURGE_DAYS=30
PRIVACY_POLICY_VERSION=2026-12-12
```

---

## 4. Verification Checklist After Setting Ad Vars

1. Connect via a non-VN IP (because `BLOCKED_COUNTRIES="VN"`) in an incognito window with AdBlock disabled.
2. Sign in with a **regular (non-admin)** Google account (Admins hide workspace ads by default, or use `/users/$id` → **Preview User UI** on a recording page).
3. Verify `GET /bff/session` includes the sanitized `ads` object without exposing raw Adsterra keys.
4. Verify `GET /bff/ad-frame?provider=adsterra&format=banner` returns HTTP `200` with `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: no-referrer`, and a per-request `Content-Security-Policy` nonce.
5. **Never click your own ads** — ad networks suspend accounts for invalid self-clicks.
