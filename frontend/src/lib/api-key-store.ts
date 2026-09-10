/**
 * Deprecated API key store.
 * StreamKeeper now exclusively uses Auth0 OIDC PKCE authentication.
 * Residual localStorage keys are automatically purged on startup.
 */

const STORAGE_KEY = "streamkeeper.api_key";

// Auto purge legacy API key from localStorage to prevent leftover sensitive data
if (typeof window !== "undefined" && window.localStorage) {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore in restricted environments
  }
}

export function getApiKey(): string | null {
  return null;
}

export function setApiKey(_key: string): void {
  // No-op: API key authentication is deprecated and removed
}

export function clearApiKey(): void {
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
}

export function maskApiKey(_key: string): string {
  return "••••••••";
}

export const apiKeyStore = {
  subscribe: () => () => {},
  getSnapshot: () => null,
  getServerSnapshot: () => null,
};
