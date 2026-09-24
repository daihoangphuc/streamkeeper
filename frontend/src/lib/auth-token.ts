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
  return !!cachedAuth0Token;
}
