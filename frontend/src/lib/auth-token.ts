/**
 * Auth token manager for StreamKeeper console.
 * Manages fallback client-side tokens (Vite dev / non-BFF mode) and delegates
 * to Cloudflare Edge BFF HttpOnly cookies when BFF is active.
 */
import {
  getBffSnapshot,
  isBffAuthenticated,
  isBffEnabled,
  subscribeBffChange,
} from "@/lib/bff-auth";

let cachedAuthToken: string | null = null;
let cachedAuthEmail: string | null = null;

const authChangeListeners = new Set<() => void>();

function notifyAuthChange() {
  authChangeListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      /* ignore */
    }
  });
}

export function subscribeAuthChange(cb: () => void): () => void {
  authChangeListeners.add(cb);
  const unsubBff = subscribeBffChange(cb);
  return () => {
    authChangeListeners.delete(cb);
    unsubBff();
  };
}

export function setExplicitAuthToken(token: string | null, email?: string | null) {
  const changed = cachedAuthToken !== token;
  cachedAuthToken = token;
  if (email !== undefined) cachedAuthEmail = email;
  if (changed) notifyAuthChange();
}

function getEffectiveAuthEmail(): string | null {
  const bff = getBffSnapshot();
  if (bff.enabled) return bff.email ?? null;
  return cachedAuthEmail;
}

export const getEffectiveAuthUserEmail = getEffectiveAuthEmail;

/**
 * Returns the effective Bearer token to send to the backend.
 * Returns null when Edge BFF is active because credentials stay in HttpOnly cookies.
 */
export async function getEffectiveAuthToken(): Promise<string | null> {
  if (isBffEnabled()) {
    return null;
  }

  if (cachedAuthToken) {
    return cachedAuthToken;
  }

  // Fallback for the same hard-refresh race: if hydration has not run yet,
  // read the persisted API key directly and promote it into memory.
  const persisted = readPersistedApiKey();
  if (persisted) {
    cachedAuthToken = persisted;
    return persisted;
  }

  return null;
}

/**
 * Synchronous snapshot of whether any authentication credential is present.
 */
export function hasAnyAuthCredential(): boolean {
  if (isBffEnabled()) {
    return isBffAuthenticated();
  }
  // Also read localStorage on every call: module-level hydration can run after
  // the first render in some chunking orders, which would otherwise look like
  // "logged out" immediately after a hard refresh.
  return !!cachedAuthToken || !!readPersistedApiKey();
}

/* -------------------------------------------------------------------------- */
/* Single-user API key credential                                              */
/* -------------------------------------------------------------------------- */

/**
 * The console can be run as a private, single-operator dashboard where the
 * fallback credential is the API key created by `apps.bootstrap create-user`.
 */
const API_KEY_STORAGE_KEY = "streamkeeper.api_key";

let persistedApiKeyHydrated = false;
let cachedPersistedApiKey: string | null = null;

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (e) => {
    if (e.key === API_KEY_STORAGE_KEY || e.key === null) {
      persistedApiKeyHydrated = false;
      cachedPersistedApiKey = null;
      hydrateApiKeyCredential();
    }
  });
}

function readPersistedApiKey(): string | null {
  if (typeof window === "undefined") return null;
  if (persistedApiKeyHydrated) return cachedPersistedApiKey;
  try {
    cachedPersistedApiKey = window.localStorage.getItem(API_KEY_STORAGE_KEY);
    persistedApiKeyHydrated = true;
    return cachedPersistedApiKey;
  } catch {
    return null;
  }
}

/** Load the persisted API key into the in-memory Bearer token at app startup. */
export function hydrateApiKeyCredential(): string | null {
  const key = readPersistedApiKey();
  if (key) {
    cachedAuthToken = key;
    notifyAuthChange();
  }
  return key;
}

/** Store (or clear) the operator's API key and use it as the Bearer token. */
export function setApiKeyCredential(key: string | null): void {
  if (typeof window !== "undefined") {
    try {
      if (key && !isBffEnabled()) {
        window.localStorage.setItem(API_KEY_STORAGE_KEY, key);
        cachedPersistedApiKey = key;
      } else {
        window.localStorage.removeItem(API_KEY_STORAGE_KEY);
        cachedPersistedApiKey = null;
      }
      persistedApiKeyHydrated = true;
    } catch {
      /* localStorage blocked: key still lives in memory for this tab */
    }
  }
  // Clear cached email so only the raw API key is sent to the backend.
  setExplicitAuthToken(isBffEnabled() ? null : key, null);
}

export function hasApiKeyCredential(): boolean {
  if (isBffEnabled()) {
    const bff = getBffSnapshot();
    return bff.authenticated && bff.mode === "api_key";
  }
  return !!readPersistedApiKey() || !!cachedAuthToken;
}

// Hydrate on module load so guards/queries see the key before the first render.
hydrateApiKeyCredential();
