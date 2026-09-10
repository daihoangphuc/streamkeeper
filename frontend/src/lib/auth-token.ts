/**
 * Unified auth token manager for StreamKeeper console.
 * Handles Auth0 OAuth 2.0 Access Tokens (OIDC PKCE in-memory) and fallback API Keys.
 */
import { getApiKey } from "./api-key-store";

type TokenGetter = () => Promise<string | null>;

let auth0Getter: TokenGetter | null = null;
let cachedAuth0Token: string | null = null;

export function setAuth0TokenGetter(getter: TokenGetter | null) {
  auth0Getter = getter;
  if (!getter) {
    cachedAuth0Token = null;
  }
}

export function setExplicitAuth0Token(token: string | null) {
  cachedAuth0Token = token;
}

/**
 * Returns the effective bearer token to send to the backend.
 * Priority:
 * 1. Auth0 Access Token (if user logged in via Auth0)
 * 2. Static API Key (legacy fallback)
 */
export async function getEffectiveAuthToken(): Promise<string | null> {
  if (cachedAuth0Token) {
    return cachedAuth0Token;
  }

  if (auth0Getter) {
    try {
      const token = await auth0Getter();
      if (token) {
        cachedAuth0Token = token;
        return token;
      }
    } catch {
      // Ignore token fetch error and fallback to API key
    }
  }

  return getApiKey();
}

/**
 * Synchronous snapshot of whether any authentication credential is present.
 */
export function hasAnyAuthCredential(): boolean {
  return !!cachedAuth0Token || !!getApiKey();
}
