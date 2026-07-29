/**
 * API key storage for the StreamKeeper console.
 *
 * Strategy: `localStorage` (single-tenant internal console, few operators).
 * Backend doc §2: the key is a long-lived secret sent as
 * `Authorization: Bearer <raw-api-key>`; it is SHA-256 hashed server-side and
 * has no expiry and no refresh flow, so there is nothing to renew — we only
 * hold it and drop it on 401.
 *
 * NOTE: localStorage is readable by any JS running on this origin (XSS).
 * If this console is ever exposed publicly, move the key behind an httpOnly
 * cookie served by a small BFF and keep this module's API surface unchanged.
 */

const STORAGE_KEY = "streamkeeper.api_key";

type Listener = () => void;

const listeners = new Set<Listener>();
let cached: string | null = null;
let hydrated = false;

function isBrowser() {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

function read(): string | null {
  if (!isBrowser()) return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    // Private mode / storage disabled.
    return null;
  }
}

function emit() {
  listeners.forEach((l) => l());
}

/** Current raw API key, or null when the operator has not entered one yet. */
export function getApiKey(): string | null {
  if (!isBrowser()) return null;
  if (!hydrated) {
    cached = read();
    hydrated = true;
  }
  return cached;
}

export function setApiKey(key: string) {
  const value = key.trim();
  if (!isBrowser()) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, value);
  } catch {
    /* ignore write failure, keep in-memory value */
  }
  cached = value || null;
  hydrated = true;
  emit();
}

export function clearApiKey() {
  if (isBrowser()) {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }
  cached = null;
  hydrated = true;
  emit();
}

export function hasApiKey(): boolean {
  return getApiKey() !== null;
}

/** Masked form for display. Never render the raw key. */
export function maskApiKey(key: string | null): string {
  if (!key) return "—";
  const head = key.slice(0, 3);
  return `${head}${"\u2022".repeat(Math.max(8, Math.min(36, key.length - 3)))}`;
}

export function subscribeApiKey(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

if (isBrowser()) {
  // Keep tabs in sync when the key is saved or cleared elsewhere.
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY) return;
    cached = read();
    hydrated = true;
    emit();
  });
}

export const apiKeyStore = {
  subscribe: subscribeApiKey,
  getSnapshot: getApiKey,
  getServerSnapshot: () => null as string | null,
};
