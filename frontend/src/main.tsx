import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./styles/fonts.css";
import "./styles.css";
import { initBffSession } from "./lib/bff-auth";
import { preloadActiveLang } from "./lib/i18n";
import { initCloudflareWebAnalytics } from "./lib/web-analytics";
import { getRouter } from "./router";

// SPA entry point. The app used to be a TanStack Start (SSR/nitro) build; on the
// VPS it is served as pure static files by the same Caddy container that
// reverse-proxies /api and /media, so no Node runtime is needed at all.
// Fire /bff/session probe and EN dictionary preload (when saved lang === "en")
// in parallel before React renders to avoid auth waterfalls and VI -> EN text flash.
const buildTimeAnalyticsToken = import.meta.env.VITE_CF_WEB_ANALYTICS_TOKEN as string | undefined;
if (buildTimeAnalyticsToken) {
  initCloudflareWebAnalytics(buildTimeAnalyticsToken);
}
void initBffSession().then((session) => {
  if (session.webAnalyticsToken) {
    initCloudflareWebAnalytics(session.webAnalyticsToken);
  }
});
const langReady = preloadActiveLang();
const router = getRouter();

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error('Root element "#root" was not found in index.html');
}

// A tab opened before a deploy can reference a chunk hash that no longer exists.
// Vite emits this event when a dynamic import fails; reload automatically so the
// fresh index.html points at the current chunks. Use a timestamp cooldown instead
// of a permanent sessionStorage flag so multiple deploys in one tab always recover.
const LEGACY_PRELOAD_FLAG = "streamkeeper.preloadReloaded";
const PRELOAD_RELOAD_TS_KEY = "streamkeeper.preloadReloadTs";
const PRELOAD_RELOAD_COOLDOWN_MS = 15_000;

try {
  sessionStorage.removeItem(LEGACY_PRELOAD_FLAG);
} catch {
  // Ignore storage restrictions in private mode.
}

window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  const now = Date.now();
  try {
    const lastRaw = sessionStorage.getItem(PRELOAD_RELOAD_TS_KEY);
    const lastTs = lastRaw ? Number(lastRaw) : 0;
    if (Number.isFinite(lastTs) && lastTs > 0 && now - lastTs < PRELOAD_RELOAD_COOLDOWN_MS) {
      return;
    }
    sessionStorage.setItem(PRELOAD_RELOAD_TS_KEY, String(now));
  } catch {
    // Private mode may deny sessionStorage; still attempt reload.
  }
  window.location.reload();
});

const container: HTMLElement = rootElement;

function mountApp() {
  createRoot(container).render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>,
  );
}

void langReady.finally(mountApp);
