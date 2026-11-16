/**
 * Auth token manager for StreamKeeper console.
 * Exclusively manages Auth0 OAuth 2.0 Access Tokens (OIDC PKCE in-memory).
 */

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
  return () => {
    authChangeListeners.delete(cb);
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
  return cachedAuth0IdToken;
}

export function getEffectiveAuthEmail(): string | null {
  return cachedAuth0Email;
}

export const getEffectiveAuthUserEmail = getEffectiveAuthEmail;

/**
 * Returns the effective Bearer token to send to the backend.
 */
export async function getEffectiveAuthToken(): Promise<string | null> {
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

function readPersistedApiKey(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(API_KEY_STORAGE_KEY);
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
      if (key) window.localStorage.setItem(API_KEY_STORAGE_KEY, key);
      else window.localStorage.removeItem(API_KEY_STORAGE_KEY);
    } catch {
      /* localStorage blocked: key still lives in memory for this tab */
    }
  }
  // Clear JWT-specific state so only the raw API key is sent to the backend.
  setExplicitAuth0Token(key, null, null);
}

export function hasApiKeyCredential(): boolean {
  return !!readPersistedApiKey() || !!cachedAuth0Token;
}

// Hydrate on module load so guards/queries see the key before the first render.
hydrateApiKeyCredential();
