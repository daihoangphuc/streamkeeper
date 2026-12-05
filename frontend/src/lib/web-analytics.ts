/**
 * Zero-cookie Cloudflare Web Analytics beacon loader.
 *
 * Accepts either a runtime token delivered by the Cloudflare Worker BFF
 * (`CF_WEB_ANALYTICS_TOKEN` -> `/bff/session`) or a build-time Vite override
 * (`VITE_CF_WEB_ANALYTICS_TOKEN`). Validates the 32-hex-char format strictly
 * before injecting `<script defer src="https://static.cloudflareinsights.com/beacon.min.js">`.
 */

const CF_BEACON_SRC = "https://static.cloudflareinsights.com/beacon.min.js";
const CF_TOKEN_RE = /^[0-9a-f]{32}$/i;

export function initCloudflareWebAnalytics(rawToken?: string | null): boolean {
  if (typeof document === "undefined") return false;
  const token = rawToken?.trim() ?? "";
  if (!token || !CF_TOKEN_RE.test(token)) return false;

  if (document.querySelector(`script[src="${CF_BEACON_SRC}"]`)) {
    return true;
  }

  const inject = () => {
    if (document.querySelector(`script[src="${CF_BEACON_SRC}"]`)) return;
    const script = document.createElement("script");
    script.defer = true;
    script.src = CF_BEACON_SRC;
    script.setAttribute("fetchpriority", "low");
    script.setAttribute("data-cf-beacon", JSON.stringify({ token }));
    document.head.appendChild(script);
  };

  const win =
    typeof window !== "undefined"
      ? (window as Window & {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        })
      : null;

  if (win && typeof win.requestIdleCallback === "function") {
    win.requestIdleCallback(inject, { timeout: 3000 });
  } else if (typeof window !== "undefined") {
    window.setTimeout(inject, 1500);
  } else {
    inject();
  }
  return true;
}
