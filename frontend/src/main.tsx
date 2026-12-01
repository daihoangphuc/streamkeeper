import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./styles/fonts.css";
import "./styles.css";
import { initBffSession } from "./lib/bff-auth";
import { preloadActiveLang } from "./lib/i18n";
import { getRouter } from "./router";

// SPA entry point. The app used to be a TanStack Start (SSR/nitro) build; on the
// VPS it is served as pure static files by the same Caddy container that
// reverse-proxies /api and /media, so no Node runtime is needed at all.
// Fire /bff/session probe and EN dictionary preload (when saved lang === "en")
// in parallel before React renders to avoid auth waterfalls and VI -> EN text flash.
void initBffSession();
const langReady = preloadActiveLang();
const router = getRouter();

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error('Root element "#root" was not found in index.html');
}

// A tab opened before a deploy can reference a chunk hash that no longer exists.
// Vite emits this event when a dynamic import fails; reload exactly once so the
// fresh index.html points at the current chunks. The sessionStorage flag stops
// a reload loop if the asset is still unavailable after the reload.
const PRELOAD_RELOAD_FLAG = "streamkeeper.preloadReloaded";
window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  try {
    if (sessionStorage.getItem(PRELOAD_RELOAD_FLAG) === "1") return;
    sessionStorage.setItem(PRELOAD_RELOAD_FLAG, "1");
  } catch {
    // Private mode may deny sessionStorage; still attempt the single reload.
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
