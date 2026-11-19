import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./styles/fonts.css";
import "./styles.css";
import { getRouter } from "./router";

// SPA entry point. The app used to be a TanStack Start (SSR/nitro) build; on the
// VPS it is served as pure static files by the same Caddy container that
// reverse-proxies /api and /media, so no Node runtime is needed at all.
const router = getRouter();

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error('Root element "#root" was not found in index.html');
}

createRoot(rootElement).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
