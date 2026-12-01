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

type TokenGetter = () => Promise<string | null>;

let auth0Getter: TokenGetter | null = null;
let cachedAuth0Token: string | null = null;
let cachedAuth0IdToken: string | null = null;
let cachedAuth0Email: string | null = null;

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

export function setAuth0TokenGetter(getter: TokenGetter | null) {
  auth0Getter = getter;
  if (!getter) {
    cachedAuth0Token = null;
    cachedAuth0IdToken = null;
    cachedAuth0Email = null;
    notifyAuthChange();
  }
}

export function setExplicitAuth0Token(
  token: string | null,
  idToken?: string | null,
  email?: string | null,
) {
  const changed = cachedAuth0Token !== token || cachedAuth0IdToken !== (idToken ?? null);
  cachedAuth0Token = token;
  if (idToken !== undefined) cachedAuth0IdToken = idToken;
  if (email !== undefined) cachedAuth0Email = email;
  if (changed) notifyAuthChange();
}

export function getEffectiveAuthIdToken(): string | null {
  return isBffEnabled() ? null : cachedAuth0IdToken;
}

function getEffectiveAuthEmail(): string | null {
  const bff = getBffSnapshot();
  if (bff.enabled) return bff.email ?? null;
  return cachedAuth0Email;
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

  if (cachedAuth0Token) {
    return cachedAuth0Token;
  }

  // Fallback for the same hard-refresh race: if hydration has not run yet,
  // read the persisted API key directly and promote it into memory.
  const persisted = readPersistedApiKey();
  if (persisted) {
    cachedAuth0Token = persisted;
    return persisted;
  }

  if (auth0Getter) {
    try {
      const token = await auth0Getter();
      if (token) {
        cachedAuth0Token = token;
        notifyAuthChange();
        return token;
      }
    } catch {
      // Ignore token fetch error
    }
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
  return !!cachedAuth0Token || !!readPersistedApiKey();
}

/* -------------------------------------------------------------------------- */
/* Single-user API key credential                                              */
/* -------------------------------------------------------------------------- */

/**
 * The console can be run as a private, single-operator dashboard where the
 * only credential is the API key created by `apps.bootstrap create-user`.
 * Auth0 code is kept in the tree but stays dormant when VITE_AUTH0_* is unset.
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
    cachedAuth0Token = key;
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
  // Clear JWT-specific state so only the raw API key is sent to the backend.
  setExplicitAuth0Token(isBffEnabled() ? null : key, null, null);
}

export function hasApiKeyCredential(): boolean {
  if (isBffEnabled()) {
    const bff = getBffSnapshot();
    return bff.authenticated && bff.mode === "api_key";
  }
  return !!readPersistedApiKey() || !!cachedAuth0Token;
}

// Hydrate on module load so guards/queries see the key before the first render.
hydrateApiKeyCredential();
