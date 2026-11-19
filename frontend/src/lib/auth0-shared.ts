/* Lightweight, always-loaded part of the Auth0 integration.
 * The heavy @auth0/auth0-react library lives in auth0-heavy.tsx and is only
 * fetched when VITE_AUTH0_* config is actually present. */
import { createContext, useContext } from "react";
import type { User as Auth0User } from "@auth0/auth0-react";

export interface Auth0Config {
  domain: string;
  clientId: string;
  audience?: string;
  redirectUri: string;
}

export function getAuth0Config(): Auth0Config | null {
  const domain = import.meta.env.VITE_AUTH0_DOMAIN as string | undefined;
  const clientId = import.meta.env.VITE_AUTH0_CLIENT_ID as string | undefined;
  const audience = import.meta.env.VITE_AUTH0_AUDIENCE as string | undefined;

  if (!domain || !clientId || !domain.trim() || !clientId.trim()) {
    return null;
  }

  const redirectUri =
    (import.meta.env.VITE_AUTH0_REDIRECT_URI as string | undefined) ||
    (typeof window !== "undefined" ? window.location.origin : "");

  return {
    domain: domain.trim(),
    clientId: clientId.trim(),
    audience: audience?.trim() || undefined,
    redirectUri,
  };
}

export function isAuth0Configured(): boolean {
  return getAuth0Config() !== null;
}

export interface AppAuthContextValue {
  isConfigured: boolean;
  isLoading: boolean;
  isAuthenticated: boolean;
  user: Auth0User | undefined;
  loginWithRedirect: (options?: unknown) => Promise<void>;
  logout: (options?: unknown) => void;
  getAccessTokenSilently: (options?: unknown) => Promise<string>;
  getIdTokenClaims: () => Promise<Record<string, unknown> | undefined>;
}

export const defaultAuthContext: AppAuthContextValue = {
  isConfigured: false,
  isLoading: false,
  isAuthenticated: false,
  user: undefined,
  loginWithRedirect: async () => {},
  logout: () => {},
  getAccessTokenSilently: async () => "",
  getIdTokenClaims: async () => undefined,
};

export const AppAuthContext = createContext<AppAuthContextValue>(defaultAuthContext);

export function useAuth0(): AppAuthContextValue {
  return useContext(AppAuthContext);
}
