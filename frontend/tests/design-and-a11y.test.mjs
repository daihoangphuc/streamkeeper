// Architectural & design-system hygiene regressions.
// Run with: npm test (from frontend/)
import assert from "node:assert/strict";
import { test } from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

await test("design system, a11y and modularity regressions", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, "..");
  const srcDir = path.resolve(root, "src");

  function walkTsx(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkTsx(full));
      else if (entry.name.endsWith(".tsx")) out.push(full);
    }
    return out;
  }

  const tsxFiles = walkTsx(srcDir);
  assert.ok(tsxFiles.length > 0, "must locate frontend TSX files");

  const colorRe =
    /(text|bg|border)-(red|green|blue|amber|emerald|zinc|slate|gray|yellow|orange|purple|pink|cyan|sky|rose)-\d+/;
  const capsRe = /uppercase\s+tracking-|tracking-\S+\s+uppercase/;

  for (const file of tsxFiles) {
    const rel = path.relative(root, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const lines = content.split(/\r?\n/);

    lines.forEach((line, idx) => {
      assert.equal(
        colorRe.test(line),
        false,
        `${rel}:${idx + 1} uses hardcoded Tailwind palette color instead of semantic token`,
      );
      assert.equal(
        capsRe.test(line),
        false,
        `${rel}:${idx + 1} uses ad-hoc uppercase tracking-* instead of design system utilities`,
      );
    });

    for (const m of content.matchAll(/<button\b[^>]*>/g)) {
      const tag = m[0].replace(/\s+/g, " ");
      assert.ok(
        /\btype=/.test(tag),
        `${rel} has raw <button> without explicit type=: ${tag.slice(0, 80)}`,
      );
    }
  }

  const playerPath = path.resolve(srcDir, "components/video-player.tsx");
  const playerLines = fs.readFileSync(playerPath, "utf8").split(/\r?\n/).length;
  assert.ok(
    playerLines < 350,
    `video-player.tsx must stay modular (< 350 lines), got ${playerLines}`,
  );

  for (const mod of [
    "components/player/player-types.ts",
    "components/player/use-hls-player.ts",
    "components/player/use-player-shortcuts.ts",
    "components/player/use-player-ui.ts",
    "components/player/player-timeline.tsx",
    "components/player/player-controls.tsx",
    "components/player/player-overlays.tsx",
    "lib/bff-auth.ts",
  ]) {
    assert.ok(fs.existsSync(path.resolve(srcDir, mod)), `missing modular file: ${mod}`);
  }

  const controlsSrc = fs.readFileSync(
    path.resolve(srcDir, "components/player/player-controls.tsx"),
    "utf8",
  );
  assert.match(controlsSrc, /whitespace-nowrap/, "player time must stay on a single line");
  assert.match(controlsSrc, /shrink-0/, "player buttons must not compress off-screen on mobile");

  const playerUiSrc = fs.readFileSync(
    path.resolve(srcDir, "components/player/use-player-ui.ts"),
    "utf8",
  );
  assert.match(playerUiSrc, /webkitEnterFullscreen/, "iOS Safari native video fullscreen fallback");

  const hlsPlayerSrc = fs.readFileSync(
    path.resolve(srcDir, "components/player/use-hls-player.ts"),
    "utf8",
  );
  assert.match(
    hlsPlayerSrc,
    /application\/vnd\.apple\.mpegurl/,
    "Safari/iOS native HLS fallback when hls.js MSE is unavailable",
  );

  const routerSrc = fs.readFileSync(path.resolve(srcDir, "router.tsx"), "utf8");
  assert.match(
    routerSrc,
    /Wrap:\s*\(\{\s*children\s*\}\)\s*=>\s*\(\s*<QueryClientProvider\s+client=\{queryClient\}>/,
    "router.tsx must provide QueryClientProvider via Wrap for the entire router tree",
  );

  const rootSrc = fs.readFileSync(path.resolve(srcDir, "routes/__root.tsx"), "utf8");
  const rootContentMatch = rootSrc.match(
    /function RootContent\(\)\s*\{([\s\S]*?)\r?\n\}\s*function RootComponent\(\)/,
  );
  assert.ok(rootContentMatch, "must locate RootContent() in src/routes/__root.tsx");
  const rootComponentMatch = rootSrc.match(
    /function RootComponent\(\)\s*\{([\s\S]*?)\r?\n\}\s*export const Route/,
  );
  assert.ok(rootComponentMatch, "must locate RootComponent() in src/routes/__root.tsx");
  assert.doesNotMatch(
    rootContentMatch[1],
    /<QueryClientProvider/,
    "QueryClientProvider must wrap RootContent from above instead of being rendered inside RootContent",
  );
  assert.match(
    rootComponentMatch[1],
    /<QueryClientProvider\s+client=\{queryClient\}>[\s\S]*<RootContent\s*\/>[\s\S]*<\/QueryClientProvider>/,
    "RootComponent must wrap RootContent inside QueryClientProvider",
  );

  const headersSrc = fs.readFileSync(path.resolve(root, "public/_headers"), "utf8");
  const cspMatch = headersSrc.match(/script-src\s+'self'\s+'sha256-([^']+)'/);
  assert.ok(cspMatch, "public/_headers must specify script-src inline SHA-256 hash");
  for (const htmlFile of ["index.html", "dist/index.html"]) {
    const fullHtmlPath = path.resolve(root, htmlFile);
    if (!fs.existsSync(fullHtmlPath)) continue;
    const html = fs.readFileSync(fullHtmlPath, "utf8");
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, `${htmlFile} must include inline boot script`);
    const actualHash = crypto.createHash("sha256").update(scriptMatch[1], "utf8").digest("base64");
    assert.equal(
      cspMatch[1],
      actualHash,
      `public/_headers CSP hash (${cspMatch[1]}) must match ${htmlFile} inline script (${actualHash})`,
    );
  }

  const workerSrc = fs.readFileSync(path.resolve(root, "worker.ts"), "utf8");
  assert.match(
    workerSrc,
    /url\.pathname\.startsWith\(["']\/media\/["']\)[\s\S]*headers\.delete\(["']cookie["']\)/,
    "worker.ts must strip cookies from /media/* proxy requests",
  );

  const publicShellSrc = fs.readFileSync(
    path.resolve(srcDir, "components/public-page-shell.tsx"),
    "utf8",
  );
  assert.doesNotMatch(
    publicShellSrc,
    /min-app-frame[^"']*overflow-y-auto|overflow-y-auto[^"']*min-app-frame/,
    "PublicPageShell must not combine min-app-frame with overflow-y-auto (breaks position: sticky)",
  );
  assert.match(
    publicShellSrc,
    /min-app-frame[^"']*overflow-x-clip/,
    "PublicPageShell must use overflow-x-clip so sticky header and sidebars stick to the viewport",
  );

  const legalDocSrc = fs.readFileSync(
    path.resolve(srcDir, "components/legal/legal-document-page.tsx"),
    "utf8",
  );
  assert.match(legalDocSrc, /lg:sticky/, "LegalDocumentPage must keep desktop TOC sticky");
  assert.match(legalDocSrc, /scroll-mt-/, "LegalDocumentPage sections must offset sticky headers");
  assert.match(
    legalDocSrc,
    /aria-current=\{isActive \? ["']location["'] : undefined\}/,
    "LegalDocumentPage must mark active TOC anchor with aria-current='location'",
  );

  const legalSpySrc = fs.readFileSync(
    path.resolve(srcDir, "components/legal/use-legal-scroll-spy.ts"),
    "utf8",
  );
  assert.match(
    legalSpySrc,
    /scrollY \+ viewportHeight >= docHeight -/,
    "useLegalScrollSpy must force-activate the final section at the bottom of the page",
  );

  for (const legalRoute of ["routes/privacy.tsx", "routes/terms.tsx"]) {
    const routeSrc = fs.readFileSync(path.resolve(srcDir, legalRoute), "utf8");
    assert.match(
      routeSrc,
      /<LegalDocumentPage\b/,
      `${legalRoute} must render shared LegalDocumentPage`,
    );
  }

  assert.match(
    hlsPlayerSrc,
    /isAbortPlayError/,
    "use-hls-player.ts must suppress benign AbortError when play() is interrupted by source switch/load",
  );
  assert.match(
    hlsPlayerSrc,
    /if\s*\(!data\?\.fatal\)\s*return;\s*\r?\n\s*console\.error\("\[HLS Error\]",\s*data\)/,
    "use-hls-player.ts must only log console.error('[HLS Error]') on fatal HLS errors",
  );

  assert.doesNotMatch(
    legalDocSrc,
    /Áp dụng cho|Applies to/,
    "LegalDocumentPage must not show redundant domain/version metadata strip",
  );

  const overlaysSrc = fs.readFileSync(
    path.resolve(srcDir, "components/player/player-overlays.tsx"),
    "utf8",
  );
  assert.match(
    overlaysSrc,
    /\{isAdmin\s*\?[\s\S]*GET \/api\/v1\/recordings\/\{recordingId\}\/playback/,
    "PlayerOverlays must hide raw playback API endpoint path from non-admin users",
  );
  assert.match(
    overlaysSrc,
    /\{isAdmin\s*\?[\s\S]*TTFF/,
    "PlayerFooterBar must guard TTFF and buffer telemetry behind isAdmin",
  );

  const discoverySrc = fs.readFileSync(path.resolve(srcDir, "routes/discovery.tsx"), "utf8");
  assert.match(
    discoverySrc,
    /isAdmin\s*\?[\s\S]*p\.room_id/,
    "DiscoveryPage must guard internal room_id metadata behind isAdmin",
  );

  const usersRouteSrc = fs.readFileSync(path.resolve(srcDir, "routes/users.tsx"), "utf8");
  assert.doesNotMatch(
    usersRouteSrc,
    /<SelectItem\s+value=["'](?:operator|viewer|owner|member)["']/,
    "routes/users.tsx role filter must expose only clean 2-role choices (Admin / User)",
  );

  const userDialogsSrc = fs.readFileSync(
    path.resolve(srcDir, "components/users/user-dialogs.tsx"),
    "utf8",
  );
  assert.doesNotMatch(
    userDialogsSrc,
    /<SelectItem\s+value=["'](?:operator|viewer|owner)["']/,
    "user-dialogs.tsx must not expose dead operator/viewer/owner choices",
  );

  const usersListSrc = fs.readFileSync(
    path.resolve(srcDir, "components/users/users-list.tsx"),
    "utf8",
  );
  assert.doesNotMatch(
    usersListSrc,
    /Trạng thái Auth0|Auth0 Status/,
    "users-list.tsx must label sign-in status generically rather than legacy Auth0",
  );
  assert.match(
    usersListSrc,
    /\bonMerge\(/,
    "users-list.tsx must trigger onMerge for merging user data cleanly",
  );

  const loginRouteSrc = fs.readFileSync(path.resolve(srcDir, "routes/login.tsx"), "utf8");
  assert.match(
    loginRouteSrc,
    /allowBreakGlassApiKey\s*=\s*params\.get\(["']apikey["']\)\s*===\s*["']1["']/,
    "routes/login.tsx must gate break-glass API key form behind ?apikey=1",
  );
  assert.match(
    loginRouteSrc,
    /showApiKeyLogin\s*=\s*!showGoogleButton\s*\|\|\s*allowBreakGlassApiKey/,
    "routes/login.tsx must show API key login only when Google is disabled or ?apikey=1 is passed",
  );
  assert.doesNotMatch(
    loginRouteSrc,
    /Đăng nhập bằng API Key|Sign in with API Key/,
    "routes/login.tsx must not expose the public API key toggle when Google OAuth is active",
  );

  assert.match(
    userDialogsSrc,
    /export function MergeUserDialog\(/,
    "user-dialogs.tsx must export MergeUserDialog",
  );

  const usersRepoSrc = fs.readFileSync(path.resolve(srcDir, "lib/repositories/users.ts"), "utf8");
  assert.match(
    usersRepoSrc,
    /async merge\(/,
    "lib/repositories/users.ts must expose merge(sourceId, targetUserId)",
  );
  assert.match(usersRouteSrc, /<MergeUserDialog\b/, "routes/users.tsx must render MergeUserDialog");

  assert.match(
    publicShellSrc,
    /useContext\(UserShellContext\)/,
    "PublicPageShell must collapse cleanly when already nested inside an outer shell",
  );
  assert.match(
    publicShellSrc,
    /showUserWorkspaceNav\s*\?\s*\[\s*\{\s*to:\s*["']\/["'],\s*label:\s*tr\(["']nav\.home["']\)/,
    "PublicPageShell logged-in user nav must include Home (/) as the first item",
  );
  assert.match(
    publicShellSrc,
    /<UserAccountMenu\b/,
    "PublicPageShell must render UserAccountMenu in the top-right header when authenticated",
  );

  const userMenuSrc = fs.readFileSync(path.resolve(srcDir, "components/user-menu.tsx"), "utf8");
  assert.match(
    userMenuSrc,
    /export function UserAccountMenu\([\s\S]*role="menu"[\s\S]*\{email\}/,
    "user-menu.tsx must export UserAccountMenu displaying user email inside role='menu'",
  );

  const mainEntrySrc = fs.readFileSync(path.resolve(srcDir, "main.tsx"), "utf8");
  assert.match(
    mainEntrySrc,
    /PRELOAD_RELOAD_TS_KEY[\s\S]*PRELOAD_RELOAD_COOLDOWN_MS/,
    "main.tsx must recover from stale dynamic-import preload errors using a cooldown rather than a permanent session lock",
  );
  assert.match(
    rootSrc,
    /resolvedLocation\?\.pathname[\s\S]*<Suspense\s+fallback=\{<RoutePageSkeleton\s*\/>\}>/,
    "routes/__root.tsx must use resolvedLocation.pathname and wrap Outlet with Suspense to keep shells intact during lazy chunk transitions",
  );

  const pricingRouteSrc = fs.readFileSync(path.resolve(srcDir, "routes/pricing.tsx"), "utf8");
  assert.match(pricingRouteSrc, /Polar/, "routes/pricing.tsx must use Polar.sh checkout");
  assert.match(
    pricingRouteSrc,
    /copy\.tiers\.studio\.name/,
    "routes/pricing.tsx must offer localized capped Studio tier",
  );
  assert.match(
    pricingRouteSrc,
    /createBillingPortalSession[\s\S]*cancelBillingOrder[\s\S]*hasActivePolarSubscription/,
    "routes/pricing.tsx must route active Polar subscribers to Customer Portal and support cancelling pending orders",
  );
  assert.match(
    pricingRouteSrc,
    /isAdminAccount[\s\S]*includedInAdmin/,
    "routes/pricing.tsx must disable paid plan purchase actions for Admin Unlimited accounts",
  );
  const enPricingSrc = fs.readFileSync(path.resolve(srcDir, "lib/i18n/pricing/en.ts"), "utf8");
  assert.match(
    enPricingSrc,
    /includedInAdmin:\s*["']Included in Admin["']/,
    "lib/i18n/pricing/en.ts must define includedInAdmin label for Admin Unlimited accounts",
  );
  assert.match(
    pricingRouteSrc,
    /useBillingVisibility[\s\S]*canAccessPricingPage[\s\S]*isAdminPreview/,
    "routes/pricing.tsx must guard visibility behind useBillingVisibility while preserving Admin preview",
  );
  assert.doesNotMatch(
    pricingRouteSrc,
    /VietQR|img\.vietqr\.io/i,
    "routes/pricing.tsx must not render legacy VietQR bank transfer UI",
  );

  for (const guardedFile of [
    "components/public-page-shell.tsx",
    "components/landing-page.tsx",
    "components/user-menu.tsx",
    "components/targets/target-dialogs.tsx",
    "components/legal/legal-document-page.tsx",
    "routes/login.tsx",
    "routes/recordings.$id.tsx",
  ]) {
    const guardedSrc = fs.readFileSync(path.resolve(srcDir, guardedFile), "utf8");
    assert.match(
      guardedSrc,
      /useBillingVisibility/,
      `${guardedFile} must gate user-facing pricing/upgrade UI behind useBillingVisibility`,
    );
  }

  const dashboardRouteSrc = fs.readFileSync(path.resolve(srcDir, "routes/dashboard.tsx"), "utf8");
  assert.match(
    dashboardRouteSrc,
    /getAdminBillingSummary[\s\S]*AdminRefundDialog/,
    "routes/dashboard.tsx must display Admin billing revenue KPIs and refund/revoke dialog",
  );

  // Zero-Telegram OPSEC check across all handwritten frontend runtime source files
  function walkTsFiles(dir) {
    const results = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...walkTsFiles(full));
      } else if (/\.(ts|tsx)$/.test(entry.name) && entry.name !== "api-schema.gen.ts") {
        results.push(full);
      }
    }
    return results;
  }
  const telegramLeaks = [];
  for (const file of walkTsFiles(srcDir)) {
    const txt = fs.readFileSync(file, "utf8");
    if (/telegram/i.test(txt)) {
      telegramLeaks.push(path.relative(srcDir, file));
    }
  }
  assert.deepEqual(
    telegramLeaks,
    [],
    `frontend/src must not leak Telegram storage references in client code: ${telegramLeaks.join(", ")}`,
  );

  const billingRepoSrc = fs.readFileSync(
    path.resolve(srcDir, "lib/repositories/billing.ts"),
    "utf8",
  );
  assert.match(
    billingRepoSrc,
    /\/api\/v1\/billing\/portal[\s\S]*\/cancel|\/cancel[\s\S]*\/api\/v1\/billing\/portal/,
    "lib/repositories/billing.ts must expose both billing portal and pending-order cancel API helpers",
  );

  const wranglerSrc = fs.readFileSync(path.resolve(root, "wrangler.jsonc"), "utf8");
  assert.match(
    wranglerSrc,
    /streamkeeper-billing-webhooks[\s\S]*streamkeeper-billing-dlq/,
    "wrangler.jsonc must bind Cloudflare Queue producer, consumer, and dead-letter queue",
  );

  const settingsRouteSrc = fs.readFileSync(path.resolve(srcDir, "routes/settings.tsx"), "utf8");
  assert.match(
    settingsRouteSrc,
    /fetchAuthProbe/,
    "routes/settings.tsx must probe authenticated /api/v1/users/me instead of WAF-blocked /metrics",
  );
  assert.doesNotMatch(
    settingsRouteSrc,
    /\bfetchMetrics\b/,
    "routes/settings.tsx must not call public /metrics (blocked with 403 by Cloudflare WAF)",
  );

  const timelineSrc = fs.readFileSync(
    path.resolve(srcDir, "components/player/player-timeline.tsx"),
    "utf8",
  );
  assert.match(
    timelineSrc,
    /requestAnimationFrame[\s\S]*scaleX\(/,
    "player-timeline.tsx must drive the playhead via rAF and GPU-composited scaleX",
  );
  assert.match(
    timelineSrc,
    /Finding 14d[\s\S]*new Image\(\)/,
    "player-timeline.tsx must preload storyboard sprite sheets so the first hover preview is instant",
  );

  const stylesSrc = fs.readFileSync(path.resolve(srcDir, "styles.css"), "utf8");
  assert.match(
    stylesSrc,
    /\.app-frame\s*\{[\s\S]*position:\s*relative;[\s\S]*overflow:\s*clip;/,
    "styles.css .app-frame must set position: relative and overflow: clip to contain sr-only/absolute descendants",
  );
  assert.match(
    stylesSrc,
    /html:has\(\.app-frame\)[\s\S]*overflow:\s*clip;/,
    "styles.css must lock root document scrolling while .app-frame is mounted to prevent double scrollbars",
  );
  assert.match(
    rootSrc,
    /<main[\s\S]*id="main-content"[\s\S]*className="[^"]*\brelative\b[^"]*\boverflow-y-auto\b[^"]*\boverscroll-y-contain\b/,
    "routes/__root.tsx #main-content must be relative + overflow-y-auto + overscroll-y-contain",
  );

  // Gói 1 — Pre-launch anti-probing & clean user UI contracts
  const adminRoutesSrc = fs.readFileSync(path.resolve(srcDir, "lib/admin-routes.ts"), "utf8");
  for (const prefix of [
    "/dashboard",
    "/nodes",
    "/proxies",
    "/webhooks",
    "/users",
    "/guide",
    "/system",
    "/settings",
  ]) {
    assert.ok(
      adminRoutesSrc.includes(`"${prefix}"`),
      `lib/admin-routes.ts must register admin-only prefix ${prefix}`,
    );
  }
  assert.match(
    rootSrc,
    /isAdminOnlyPath/,
    "routes/__root.tsx must use isAdminOnlyPath to redirect non-admin users early",
  );

  const docTitleSrc = fs.readFileSync(path.resolve(srcDir, "hooks/use-document-title.ts"), "utf8");
  assert.match(
    docTitleSrc,
    /isAdminOnlyPath/,
    "use-document-title.ts must hide admin page titles from non-admin users",
  );

  const adminGuardSrc = fs.readFileSync(path.resolve(srcDir, "components/admin-guard.tsx"), "utf8");
  assert.doesNotMatch(
    adminGuardSrc,
    /auth\.verifyingAdmin/,
    "admin-guard.tsx must use neutral loading copy instead of leaking admin role checks",
  );

  const sitemapSrc = fs.readFileSync(path.resolve(root, "public/sitemap.xml"), "utf8");
  for (const hiddenPath of [
    "/webhooks",
    "/settings",
    "/users",
    "/nodes",
    "/dashboard",
    "/targets",
    "/recordings",
    "/discovery",
  ]) {
    assert.equal(
      sitemapSrc.includes(hiddenPath),
      false,
      `public/sitemap.xml must not expose private/admin path ${hiddenPath}`,
    );
  }

  const robotsSrc = fs.readFileSync(path.resolve(root, "public/robots.txt"), "utf8");
  for (const disallow of ["/dashboard", "/nodes", "/users", "/system", "/settings", "/api/"]) {
    assert.ok(
      robotsSrc.includes(`Disallow: ${disallow}`),
      `public/robots.txt must disallow ${disallow}`,
    );
  }

  const pricingSrc = fs.readFileSync(path.resolve(srcDir, "routes/pricing.tsx"), "utf8");
  assert.doesNotMatch(
    pricingSrc,
    /Cloudflare Queues/i,
    "routes/pricing.tsx FAQ must not leak internal infrastructure names",
  );
  assert.match(
    pricingSrc,
    /isAdminAccount\s*\?[\s\S]*POLAR_ACCESS_TOKEN/,
    "routes/pricing.tsx must hide POLAR_* env var guidance behind isAdminAccount",
  );

  assert.doesNotMatch(
    hlsPlayerSrc,
    /npm install/,
    "use-hls-player.ts must never display developer npm install hints in UI errors",
  );

  const thumbSrc = fs.readFileSync(path.resolve(srcDir, "components/recording-thumb.tsx"), "utf8");
  assert.match(
    thumbSrc,
    /Boolean\(thumbnailUrl\s*\|\|\s*thumbnailKey\)/,
    "recording-thumb.tsx must load presigned thumbnailUrl even when backend scrubs thumbnail_key for non-admin",
  );
  assert.doesNotMatch(
    thumbSrc,
    /thumbnail_key\s*=\s*null/,
    "recording-thumb.tsx must not display raw database field names in tooltips",
  );

  const loginSrc = fs.readFileSync(path.resolve(srcDir, "routes/login.tsx"), "utf8");
  assert.doesNotMatch(
    loginSrc,
    /Khôi phục quản trị khẩn cấp/,
    "routes/login.tsx must use neutral access-key login copy instead of exposing emergency admin recovery text",
  );

  // Gói 2 — Admin User Inspector (Read-Only + Preview User UI) contracts
  const userInspectSrc = fs.readFileSync(path.resolve(srcDir, "routes/users_.$id.tsx"), "utf8");
  assert.match(
    userInspectSrc,
    /<AdminGuard>/,
    "routes/users_.$id.tsx must wrap content in AdminGuard",
  );
  assert.match(
    userInspectSrc,
    /preview\??:\s*"user"/,
    "routes/users_.$id.tsx must support Preview User UI toggle",
  );
  assert.doesNotMatch(
    userInspectSrc,
    /recordingsRepository\.remove|targetsRepository\.remove/,
    "routes/users_.$id.tsx must stay strictly read-only with zero delete mutations",
  );

  const recordingDetailSrc = fs.readFileSync(
    path.resolve(srcDir, "routes/recordings.$id.tsx"),
    "utf8",
  );
  assert.match(
    recordingDetailSrc,
    /!inspectUserId\s*\?[\s\S]*tr\("common\.delete"\)/,
    "routes/recordings.$id.tsx must hide Delete button while inspecting another user",
  );

  const targetDetailSrc = fs.readFileSync(path.resolve(srcDir, "routes/targets.$id.tsx"), "utf8");
  assert.match(
    targetDetailSrc,
    /inspectUserId\s*\?\s*undefined\s*:/,
    "routes/targets.$id.tsx must hide Pause/Stop/Delete action bar while inspecting another user",
  );

  // Vietnam PDPL (Law 91/2025/QH15 & Decree 356/2025/ND-CP) + Trial-only safety contracts
  assert.equal(
    sitemapSrc.includes("/pricing"),
    false,
    "public/sitemap.xml must not expose /pricing while running in trial-only hidden billing mode",
  );
  assert.match(
    loginSrc,
    /useState\(false\)[\s\S]*privacy\.consentCheckboxLead[\s\S]*markPendingPrivacyConsent/,
    "routes/login.tsx must require an explicit unchecked opt-in consent checkbox before Google sign-in",
  );
  assert.match(
    userMenuSrc,
    /LazyPrivacyDataDialog[\s\S]*userMenu\.privacyAndData/,
    "components/user-menu.tsx must provide self-service Privacy & My Data dialog for export/rectification/erasure",
  );
  assert.match(
    rootSrc,
    /LazyPrivacyConsentGate[\s\S]*requiresPrivacyConsent/,
    "routes/__root.tsx must mount LazyPrivacyConsentGate for unconsented non-admin users",
  );
  const consentGateSrc = fs.readFileSync(
    path.resolve(srcDir, "components/privacy-consent-gate.tsx"),
    "utf8",
  );
  assert.match(
    consentGateSrc,
    /useState<boolean>\(\(\)\s*=>\s*hasPendingPrivacyConsent\(\)\)[\s\S]*\|\|\s*autoSubmitting/,
    "privacy-consent-gate.tsx must suppress the modal while auto-submitting fresh /login consent",
  );

  // Territorial restriction (non-VN international service) + Vietnamese locale removal contracts
  const indexHtmlSrc = fs.readFileSync(path.resolve(root, "index.html"), "utf8");
  const i18nConfigSrc = fs.readFileSync(path.resolve(srcDir, "lib/i18n-config.ts"), "utf8");
  assert.doesNotMatch(
    indexHtmlSrc,
    /Ghi hình livestream|Tự động theo dõi|vi:\s*"vi"/,
    "frontend/index.html must use English metadata and exclude Vietnamese language mapping",
  );
  assert.doesNotMatch(
    i18nConfigSrc,
    /"vi"/,
    "src/lib/i18n-config.ts must not register Vietnamese ('vi') in SUPPORTED_LANGS",
  );
  assert.match(
    wranglerSrc,
    /"BLOCKED_COUNTRIES"\s*:\s*"VN"/,
    "frontend/wrangler.jsonc must enforce BLOCKED_COUNTRIES=VN at Cloudflare Edge",
  );
  assert.match(
    wranglerSrc,
    /"run_worker_first"\s*:\s*\[[\s\S]*"\/\*"/,
    "frontend/wrangler.jsonc must run Worker first on HTML page routes so Edge geo-blocking applies before SPA assets",
  );

  // Ad-supported free check-in & CSP sandbox isolation contracts
  const adSlotSrc = fs.readFileSync(path.resolve(srcDir, "components/ads/ad-slot.tsx"), "utf8");
  assert.match(
    adSlotSrc,
    /SAME_ORIGIN_SANDBOX\s*=\s*\n?\s*"allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms"/,
    "AdSlot same-origin sandbox must strictly omit allow-same-origin and allow-top-navigation",
  );
  assert.match(
    adSlotSrc,
    /isVerifiedCrossOriginSafeFrame\(plan\.src,\s*adsConfig\?\.frameOrigin,\s*currentOrigin\)/,
    "AdSlot may enable SafeFrame allow-same-origin ONLY after strict cross-origin origin verification",
  );
  assert.doesNotMatch(
    adSlotSrc,
    /"[^"\r\n]*allow-top-navigation[^"\r\n]*"/,
    "AdSlot iframe must never grant allow-top-navigation to ad creatives",
  );
  assert.match(
    adSlotSrc,
    /colorScheme:\s*theme/,
    "AdSlot iframe must sync color-scheme with parent theme to prevent opaque white canvases in dark mode",
  );
  assert.match(
    adSlotSrc,
    /referrerPolicy="(?:origin|no-referrer)"/,
    "AdSlot iframe must never leak private recording paths in the Referer header",
  );
  assert.match(
    publicShellSrc,
    /LazyFreeRenewalDialog[\s\S]*LazyAdConsentBanner/,
    "PublicPageShell must wire lazy FreeRenewalDialog and AdConsentBanner",
  );
  const revenueRouteSrc = fs.readFileSync(path.resolve(srcDir, "routes/revenue.tsx"), "utf8");
  assert.match(
    revenueRouteSrc,
    /<AdminGuard>/,
    "routes/revenue.tsx must wrap the Ad Revenue dashboard in AdminGuard",
  );
  assert.doesNotMatch(
    headersSrc,
    /frame-src[^;]*\bhttps:\s*[;$]/,
    "public/_headers main SPA CSP must never allow wildcard frame-src https:",
  );
  assert.match(
    headersSrc,
    /frame-src[^;]*https:\/\/www\.youtube-nocookie\.com/,
    "public/_headers CSP frame-src must allow privacy-enhanced YouTube nocookie embeds",
  );
  const gatewayStaticPath = path.resolve(root, "../gateway/src/static_files.rs");
  if (fs.existsSync(gatewayStaticPath)) {
    const gatewayStaticSrc = fs.readFileSync(gatewayStaticPath, "utf8");
    assert.match(
      gatewayStaticSrc,
      /frame-src[^;]*https:\/\/www\.youtube-nocookie\.com/,
      "gateway/src/static_files.rs CSP frame-src must stay in parity with public/_headers",
    );
    assert.doesNotMatch(
      gatewayStaticSrc,
      /frame-src[^;]*\bhttps:\s*[;$]/,
      "gateway/src/static_files.rs CSP must never allow wildcard frame-src https:",
    );
  }

  // Zero-LCP Click-to-Play demo video facade contract
  const demoVideoSrc = fs.readFileSync(
    path.resolve(srcDir, "components/landing-demo-video.tsx"),
    "utf8",
  );
  assert.match(
    demoVideoSrc,
    /https:\/\/www\.youtube-nocookie\.com\/embed\//,
    "landing-demo-video.tsx must use privacy-enhanced youtube-nocookie.com embeds",
  );
  assert.doesNotMatch(
    demoVideoSrc,
    /youtube\.com\/embed\//,
    "landing-demo-video.tsx must not use cookie-setting youtube.com/embed URLs",
  );
  assert.match(
    demoVideoSrc,
    /activated\s*\?\s*\(\s*<iframe\b/,
    "landing-demo-video.tsx must defer YouTube iframe mounting behind Click-to-Play state",
  );
  assert.match(
    demoVideoSrc,
    /loading="lazy"/,
    "landing-demo-video.tsx preview poster must lazy-load below the fold",
  );
  assert.doesNotMatch(
    demoVideoSrc,
    /fetchPriority|fetchpriority/,
    "landing-demo-video.tsx below-the-fold lazy poster must not combine fetchpriority with loading='lazy'",
  );
  assert.match(
    demoVideoSrc,
    /width=\{1200\}[\s\S]*height=\{630\}/,
    "landing-demo-video.tsx poster must declare intrinsic dimensions to prevent CLS",
  );

  // International SEO & Accessible FAQ Accordion contracts
  const ogCardBuf = fs.readFileSync(path.resolve(root, "public/og-card.png"));
  assert.equal(
    ogCardBuf.subarray(1, 4).toString("ascii"),
    "PNG",
    "public/og-card.png must be a valid PNG",
  );
  assert.equal(ogCardBuf.readUInt32BE(16), 1200, "public/og-card.png must be 1200px wide");
  assert.equal(ogCardBuf.readUInt32BE(20), 630, "public/og-card.png must be 630px tall");
  assert.match(
    headersSrc,
    /\/og-card\.png[\r\n]+\s+!\s+Cross-Origin-Resource-Policy[\r\n]+\s+Cross-Origin-Resource-Policy:\s*cross-origin/,
    "public/_headers must detach same-origin CORP and set cross-origin on /og-card.png for social previews (Reddit/X/Discord)",
  );
  assert.match(
    sitemapSrc,
    /<loc>https:\/\//,
    "public/sitemap.xml must use absolute HTTPS URLs in <loc>",
  );
  assert.match(
    sitemapSrc,
    /hreflang="x-default"/,
    "public/sitemap.xml must declare x-default hreflang",
  );
  assert.equal(
    sitemapSrc.includes("/pricing"),
    false,
    "public/sitemap.xml must not expose /pricing",
  );
  assert.equal(
    sitemapSrc.includes("/revenue"),
    false,
    "public/sitemap.xml must not expose /revenue",
  );
  assert.match(
    robotsSrc,
    /Sitemap:\s*https:\/\//,
    "public/robots.txt must include Sitemap directive",
  );
  assert.match(robotsSrc, /Disallow:\s*\/revenue/, "public/robots.txt must disallow /revenue");
  assert.match(robotsSrc, /Disallow:\s*\/pricing/, "public/robots.txt must disallow /pricing");

  const langRouteSrc = fs.readFileSync(path.resolve(srcDir, "routes/$lang.tsx"), "utf8");
  assert.match(
    langRouteSrc,
    /throw\s+notFound\(\)/,
    "routes/$lang.tsx must throw notFound() for unrecognized locale slugs to avoid Soft 404s",
  );
  assert.match(
    rootSrc,
    /resolveSeoLandingPath\(pathname\)\s*!==\s*null/,
    "routes/__root.tsx must treat all localized SEO landing paths as public routes",
  );
  const landingPageSrc = fs.readFileSync(
    path.resolve(srcDir, "components/landing-page.tsx"),
    "utf8",
  );
  assert.match(
    landingPageSrc,
    /<details[\s\S]*<summary/,
    "landing-page.tsx must render an accessible native <details>/<summary> FAQ accordion",
  );
  assert.doesNotMatch(
    landingPageSrc,
    /<summary[\s\S]*?<h[1-6]\b[\s\S]*?<\/summary>/,
    "landing-page.tsx <summary> must not contain heading elements (ARIA/a11y best practice)",
  );

  assert.match(
    loginSrc,
    /const\s+defaultRedirect\s*=\s*getLocalizedLandingPath\(lang\)/,
    "routes/login.tsx must default post-login redirect to the localized Home page",
  );

  const mobileNavSrc = fs.readFileSync(
    path.resolve(srcDir, "components/mobile-carousel-nav.tsx"),
    "utf8",
  );
  const appShellSrc = fs.readFileSync(path.resolve(srcDir, "components/app-shell.tsx"), "utf8");
  const sidebarRoutes = Array.from(
    appShellSrc.matchAll(/\{\s*to:\s*"(\/[a-z]+)",\s*labelKey:/g),
    (m) => m[1],
  );
  assert.deepEqual(
    sidebarRoutes,
    [
      "/dashboard",
      "/revenue",
      "/discovery",
      "/targets",
      "/recordings",
      "/nodes",
      "/proxies",
      "/webhooks",
      "/users",
      "/guide",
      "/system",
      "/settings",
    ],
    "AppSidebar NAV_DEFINITIONS must keep all 12 admin routes in canonical order",
  );
  const adminBlock = mobileNavSrc.match(
    /if\s*\(role === "admin"\)\s*\{([\s\S]*?)if\s*\(role === "user"\)/,
  );
  assert.ok(adminBlock, "MobileCarouselNav must define dedicated admin items block");
  const mobileAdminRoutes = Array.from(adminBlock[1].matchAll(/to:\s*"(\/[a-z]+)"/g), (m) => m[1]);
  assert.deepEqual(
    mobileAdminRoutes,
    sidebarRoutes,
    "MobileCarouselNav admin routes must match desktop AppSidebar 1:1 in exact order",
  );
  assert.match(
    rootSrc,
    /readyToRenderWorkspace\s*\?\s*currentUser\.isAdmin\s*\?\s*"admin"\s*:\s*"user"/,
    "routes/__root.tsx must assign mobileNavRole='admin' for logged-in admins across all routes including Home",
  );
  assert.match(
    mobileNavSrc,
    /<nav[\s\S]*?dir="ltr"[\s\S]*?sk-carousel-shell/,
    "MobileCarouselNav must pin dir='ltr' on outer nav shell so Arabic RTL never mirrors wheel geometry",
  );
  for (const key of ["nav.features", "nav.demo", "nav.faq"]) {
    assert.ok(
      mobileNavSrc.includes(`tr("${key}")`),
      `MobileCarouselNav must localize ${key} via i18n`,
    );
  }
  const pointerDownMatch = mobileNavSrc.match(
    /const handlePointerDown\s*=\s*\([^)]*\)\s*=>\s*\{([\s\S]*?)\r?\n\s*\};/,
  );
  assert.ok(pointerDownMatch, "MobileCarouselNav must define handlePointerDown");
  assert.doesNotMatch(
    pointerDownMatch[1],
    /setPointerCapture/,
    "MobileCarouselNav must defer setPointerCapture until drag threshold so mobile taps on outer items like Channels fire reliably",
  );
  assert.match(
    mobileNavSrc,
    /onClick=\{\(event\)\s*=>\s*\{[\s\S]*?animateToIndex\(idx,\s*\{\s*initialVelocity:\s*0,\s*commitNav:\s*true\s*\}\)/,
    "MobileCarouselNav buttons must keep a native onClick fallback calling animateToIndex with commitNav: true",
  );

  assert.match(
    adSlotSrc,
    /AD_FRAME_CONNECT_TIMEOUT_MS/,
    "AdSlot must guard cross-origin SafeFrame iframes with a connect timeout watchdog",
  );
  assert.match(
    adSlotSrc,
    /frame_ready/,
    "AdSlot must listen for SafeFrame frame_ready handshake before revealing the iframe",
  );

  assert.match(
    publicShellSrc,
    /key=\{resolvedPathname\}/,
    "PublicPageShell must key its content container on resolvedPathname (not pending pathname) so leaving /discovery never remounts DiscoveryPage during lazy route transitions",
  );

  assert.match(
    discoverySrc,
    /stripTrailingSlashes\(router\.state\.location\.pathname\)\s*!==\s*["']\/discovery["']/,
    "routes/discovery.tsx must abort search-param sync when router is already navigating away from /discovery",
  );
  assert.match(
    discoverySrc,
    /\(initialSearch\.q\s*\?\?\s*undefined\)\s*===\s*nextSearch\.q/,
    "routes/discovery.tsx must skip redundant replace navigation when search params are unchanged",
  );

  const usersSrc = fs.readFileSync(path.resolve(srcDir, "routes/users.tsx"), "utf8");
  assert.match(
    usersSrc,
    /stripTrailingSlashes\(router\.state\.location\.pathname\)\s*!==\s*["']\/users["']/,
    "routes/users.tsx must abort search-param sync when router is already navigating away from /users",
  );

  const i18nSrc = fs.readFileSync(path.resolve(srcDir, "lib/i18n.ts"), "utf8");
  assert.match(
    i18nSrc,
    /normalizeStoredLang\(e\.newValue\)/,
    "i18n.ts cross-tab storage listener must apply normalizeStoredLang(e.newValue)",
  );

  // Pixel-exact control geometry regressions (segmented toggle, checkbox radius, collapsible mobile filters).
  const segmentedSrc = fs.readFileSync(
    path.resolve(srcDir, "components/ui/segmented-control.tsx"),
    "utf8",
  );
  assert.match(segmentedSrc, /role="radiogroup"/, "SegmentedControl uses radiogroup semantics");
  assert.match(
    segmentedSrc,
    /rounded-\[10px\][^"]*p-\[3px\]/,
    "SegmentedControl outer frame uses 10px radius + 3px inset",
  );
  assert.match(
    segmentedSrc,
    /rounded-\[6px\]/,
    "SegmentedControl inner thumb uses 6px concentric radius",
  );

  const checkboxSrc = fs.readFileSync(path.resolve(srcDir, "components/ui/checkbox.tsx"), "utf8");
  assert.doesNotMatch(
    checkboxSrc,
    /\brounded-sm\b/,
    "Checkbox must not use rounded-sm (8px in our scale, which turns a 16-18px box into a circle)",
  );
  assert.match(checkboxSrc, /rounded-\[5px\]/, "Checkbox uses crisp 5px/4px corners");

  const recToolbarSrc = fs.readFileSync(
    path.resolve(srcDir, "components/recordings/recordings-toolbar.tsx"),
    "utf8",
  );
  assert.match(
    recToolbarSrc,
    /aria-expanded=\{expanded\}/,
    "RecordingsToolbar collapses secondary filters on mobile behind an accessible toggle",
  );

  const revenueSrc = fs.readFileSync(path.resolve(srcDir, "routes/revenue.tsx"), "utf8");
  assert.match(revenueSrc, /<SegmentedControl/, "Ad Revenue day switcher uses SegmentedControl");
  assert.doesNotMatch(revenueSrc, /\btransition-all\b/, "revenue.tsx must not use transition-all");

  // Scroll-to-top restoration for both Admin fixed-viewport (#main-content) and window shells.
  const scrollRouterSrc = fs.readFileSync(path.resolve(srcDir, "router.tsx"), "utf8");
  assert.match(
    scrollRouterSrc,
    /scrollRestoration:\s*true/,
    "router must enable scrollRestoration",
  );
  assert.match(
    scrollRouterSrc,
    /scrollRestorationBehavior:\s*["']instant["']/,
    "router must override html scroll-behavior: smooth on route transitions",
  );
  assert.match(
    scrollRouterSrc,
    /scrollToTopSelectors:\s*\[["']#main-content["']\]/,
    "router must reset #main-content scroll container to top on forward navigation",
  );
  const scrollRootSrc = fs.readFileSync(path.resolve(srcDir, "routes/__root.tsx"), "utf8");
  assert.match(
    scrollRootSrc,
    /data-scroll-restoration-id=["']main-content["']/,
    "Admin shell <main id='main-content'> must carry stable data-scroll-restoration-id",
  );
  const scrollRecIndexSrc = fs.readFileSync(
    path.resolve(srcDir, "routes/recordings.index.tsx"),
    "utf8",
  );
  assert.match(
    scrollRecIndexSrc,
    /document\.getElementById\(["']main-content["']\)/,
    "recordings.index pagination scrollToTopAccessible must also reset #main-content",
  );

  console.log("design system, a11y & modularity regressions: OK");
});
