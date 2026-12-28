import { useSyncExternalStore } from "react";
import { parsePublicAdsConfig, type PublicAdsConfig } from "@/lib/ads-config";
import { registerCachePurger } from "@/lib/query-client";
import { clearUiBootHint, readUiBootHint, writeUiBootHint } from "@/lib/ui-boot-hint";

registerCachePurger(() => {
  clearUiBootHint();
});

export type BillingMode = "hidden" | "beta" | "enabled";

export type BffSessionState = {
  checked: boolean;
  enabled: boolean;
  authenticated: boolean;
  googleEnabled: boolean;
  billingMode?: BillingMode;
  turnstileSiteKey?: string;
  webAnalyticsToken?: string;
  ads?: PublicAdsConfig;
  mode?: "api_key" | "google";
  email?: string;
};

function parseBillingMode(raw: unknown): BillingMode | undefined {
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "hidden" || norm === "beta" || norm === "enabled") return norm;
  return undefined;
}

const API_KEY_STORAGE_KEY = "streamkeeper.api_key";

const BFF_SESSION_TIMEOUT_MS = 8_000;
const GEO_451_RELOAD_TS_KEY = "streamkeeper.geo451ReloadTs";
const GEO_451_RELOAD_COOLDOWN_MS = 30_000;

/** fetch with a hard deadline so a stalled edge/network can never freeze SPA boot. */
function fetchWithTimeout(input: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(input, { ...init, signal: controller.signal }).finally(() => {
    clearTimeout(timer);
  });
}

let state: BffSessionState = {
  checked: false,
  enabled: false,
  authenticated: false,
  googleEnabled: false,
};

let initPromise: Promise<BffSessionState> | null = null;
let loggingOut = false;
const listeners = new Set<() => void>();

export function isBffLoggingOut(): boolean {
  return loggingOut;
}

export function markBffLoggingOut(active = true): void {
  loggingOut = active;
}

function notify() {
  listeners.forEach((cb) => {
    try {
      cb();
    } catch {
      /* ignore listener errors */
    }
  });
}

function setState(next: BffSessionState) {
  state = next;
  notify();
}

export function subscribeBffChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getBffSnapshot(): BffSessionState {
  return state;
}

export function useBffSession(): BffSessionState {
  return useSyncExternalStore(subscribeBffChange, getBffSnapshot, getBffSnapshot);
}

export function useBffSelector<T>(selector: (snapshot: BffSessionState) => T): T {
  return useSyncExternalStore(
    subscribeBffChange,
    () => selector(state),
    () => selector(state),
  );
}

export function isBffChecked(): boolean {
  return state.checked;
}

export function isBffEnabled(): boolean {
  return state.checked && state.enabled;
}

export function isBffAuthenticated(): boolean {
  return state.checked && state.enabled && state.authenticated;
}

function readAndClearLegacyApiKey(clearNow: boolean): string | null {
  if (typeof window === "undefined") return null;
  try {
    const val = window.localStorage.getItem(API_KEY_STORAGE_KEY);
    if (clearNow && val) {
      window.localStorage.removeItem(API_KEY_STORAGE_KEY);
    }
    return val;
  } catch {
    return null;
  }
}

function clearLegacyApiKey(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(API_KEY_STORAGE_KEY);
  } catch {
    /* ignore storage error */
  }
}

async function parseJsonSafe(res: Response): Promise<Record<string, unknown> | null> {
  const ct = res.headers.get("content-type") ?? "";
  if (!ct.includes("application/json")) return null;
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

type BootWindow = Window & {
  __skBffBoot?: Promise<Response | null>;
};

export async function initBffSession(force = false): Promise<BffSessionState> {
  if (typeof window === "undefined") return state;
  if (!force && state.checked) return state;
  if (!force && initPromise) return initPromise;

  initPromise = (async () => {
    try {
      let res: Response | null = null;
      const bootWin = window as BootWindow;
      if (!force && bootWin.__skBffBoot) {
        const earlyPromise = bootWin.__skBffBoot;
        delete bootWin.__skBffBoot;
        // The inline index.html probe has no deadline of its own; never let a
        // stalled early fetch block React boot (fall through to the timed fetch).
        res = await Promise.race([
          earlyPromise,
          new Promise<null>((resolve) => {
            setTimeout(() => resolve(null), BFF_SESSION_TIMEOUT_MS);
          }),
        ]);
      }
      if (!res) {
        res = await fetchWithTimeout(
          "/bff/session",
          {
            method: "GET",
            headers: { Accept: "application/json" },
            credentials: "same-origin",
            cache: "no-store",
          },
          BFF_SESSION_TIMEOUT_MS,
        );
      }
      const data = await parseJsonSafe(res);
      if (res.status === 451) {
        // Region blocked at Edge — reload ONCE so the clean HTTP 451 notice can
        // render. Guard with a cooldown: if the document keeps coming from cache
        // (or geo flaps between PoPs) an unguarded reload loops forever and the
        // app never paints. After the cooldown, fall through to the normal
        // unauthenticated state so the UI renders instead of spinning.
        let lastReloadTs = 0;
        try {
          lastReloadTs = Number(sessionStorage.getItem(GEO_451_RELOAD_TS_KEY) ?? "0") || 0;
        } catch {
          /* private mode */
        }
        if (Date.now() - lastReloadTs > GEO_451_RELOAD_COOLDOWN_MS) {
          try {
            sessionStorage.setItem(GEO_451_RELOAD_TS_KEY, String(Date.now()));
          } catch {
            /* private mode */
          }
          window.location.reload();
          return state;
        }
      }
      if (res.status >= 500 && state.checked && state.enabled && state.authenticated) {
        // Transient upstream/Google refresh outage: preserve current authenticated
        // client state instead of forcing a false logout while the cookie is still valid.
        return state;
      }
      const billingMode = parseBillingMode(data?.billingMode);
      const webAnalyticsToken =
        typeof data?.webAnalyticsToken === "string" && data.webAnalyticsToken.trim()
          ? data.webAnalyticsToken.trim()
          : undefined;
      const ads = parsePublicAdsConfig(data?.ads);
      if (!res.ok || !data || data.enabled !== true) {
        setState({
          checked: true,
          enabled: false,
          authenticated: false,
          googleEnabled: false,
          ...(billingMode ? { billingMode } : {}),
          ...(webAnalyticsToken ? { webAnalyticsToken } : {}),
          ...(ads ? { ads } : {}),
        });
        return state;
      }

      let authenticated = Boolean(data.authenticated);
      let mode: BffSessionState["mode"] =
        data.mode === "api_key" || data.mode === "google" ? data.mode : undefined;
      let email = typeof data.email === "string" ? data.email : undefined;
      const googleEnabled = Boolean(data.googleEnabled);
      const turnstileSiteKey =
        typeof data.turnstileSiteKey === "string" && data.turnstileSiteKey.trim()
          ? data.turnstileSiteKey.trim()
          : undefined;

      if (authenticated) {
        loggingOut = false;
        clearLegacyApiKey();
        if (email) {
          const existingHint = readUiBootHint();
          const normEmail = email.toLowerCase().trim();
          if (existingHint?.email && existingHint.email !== normEmail) {
            writeUiBootHint({
              authenticated: true,
              isAdmin: false,
              planTier: "free",
              email: normEmail,
            });
          }
        }
      } else {
        // Transparent one-time migration for operators who had an API key in localStorage
        // before Edge BFF was enabled (skip when Turnstile interactive challenge is required).
        const legacyKey = turnstileSiteKey ? null : readAndClearLegacyApiKey(false);
        if (legacyKey && legacyKey.trim()) {
          try {
            const upgrade = await fetchWithTimeout(
              "/bff/login/key",
              {
                method: "POST",
                credentials: "same-origin",
                headers: {
                  "Content-Type": "application/json",
                  Accept: "application/json",
                  "X-Requested-With": "StreamKeeper",
                },
                body: JSON.stringify({ apiKey: legacyKey.trim() }),
              },
              BFF_SESSION_TIMEOUT_MS,
            );
            const upgradeData = await parseJsonSafe(upgrade);
            if (upgrade.ok && upgradeData?.authenticated === true) {
              authenticated = true;
              mode = "api_key";
              email = typeof upgradeData.email === "string" ? upgradeData.email : undefined;
              clearLegacyApiKey();
            } else if (upgrade.status === 401 || upgrade.status === 403) {
              clearLegacyApiKey();
            }
          } catch {
            /* keep unauthenticated state if migration request failed */
          }
        }
        if (!authenticated) {
          clearUiBootHint();
        }
      }

      setState({
        checked: true,
        enabled: true,
        authenticated,
        googleEnabled,
        ...(billingMode ? { billingMode } : {}),
        ...(turnstileSiteKey ? { turnstileSiteKey } : {}),
        ...(webAnalyticsToken ? { webAnalyticsToken } : {}),
        ...(ads ? { ads } : {}),
        ...(authenticated ? { mode, email } : {}),
      });
      return state;
    } catch {
      setState({
        checked: true,
        enabled: false,
        authenticated: false,
        googleEnabled: false,
      });
      return state;
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

export async function loginBffWithApiKey(
  apiKey: string,
  turnstileToken?: string,
): Promise<BffSessionState> {
  const payload: Record<string, string> = { apiKey };
  if (turnstileToken && turnstileToken.trim()) {
    payload.turnstileToken = turnstileToken.trim();
  }
  const res = await fetch("/bff/login/key", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Requested-With": "StreamKeeper",
    },
    body: JSON.stringify(payload),
  });

  const data = await parseJsonSafe(res);
  if (!res.ok) {
    const detail =
      typeof data?.detail === "string" && data.detail.trim()
        ? data.detail.trim()
        : `HTTP ${res.status}`;
    throw new Error(detail);
  }

  loggingOut = false;
  clearLegacyApiKey();
  setState({
    ...state,
    checked: true,
    enabled: true,
    authenticated: true,
    googleEnabled: Boolean(data?.googleEnabled),
    mode: "api_key",
    email: typeof data?.email === "string" ? data.email : undefined,
  });
  return state;
}

export function startBffGoogleLogin(redirectPath?: string): void {
  const safeRedirect =
    redirectPath && redirectPath.startsWith("/") && !redirectPath.startsWith("//")
      ? redirectPath
      : "/";
  window.location.assign(`/bff/login/google?redirect=${encodeURIComponent(safeRedirect)}`);
}

export async function logoutBff(): Promise<void> {
  loggingOut = true;
  try {
    await fetch("/bff/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "X-Requested-With": "StreamKeeper",
      },
    });
  } catch {
    /* still clear local BFF state */
  }
  clearLegacyApiKey();
  clearUiBootHint();
  setState({
    ...state,
    checked: true,
    enabled: true,
    authenticated: false,
    mode: undefined,
    email: undefined,
  });
}

export function markBffUnauthorized(): void {
  clearUiBootHint();
  if (!state.enabled || !state.authenticated) return;
  setState({
    ...state,
    authenticated: false,
    mode: undefined,
    email: undefined,
  });
}
