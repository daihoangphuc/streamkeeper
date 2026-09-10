/**
 * Auth token manager for StreamKeeper console.
 * Exclusively manages Auth0 OAuth 2.0 Access Tokens (OIDC PKCE in-memory).
 */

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
 * Returns the effective Bearer token to send to the backend.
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
      // Ignore token fetch error
    }
  }

  return null;
}

/**
 * Synchronous snapshot of whether any authentication credential is present.
 */
export function hasAnyAuthCredential(): boolean {
  return !!cachedAuth0Token;
}
