/* eslint-disable react-refresh/only-export-components -- config getter/context hook are consumed across the app */
import React, { createContext, useContext, useEffect, useMemo } from "react";
import { Auth0Provider, useAuth0 as useAuth0Raw, type User as Auth0User } from "@auth0/auth0-react";
import { setAuth0TokenGetter } from "./auth-token";

interface Auth0Config {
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

const defaultAuthContext: AppAuthContextValue = {
  isConfigured: false,
  isLoading: false,
  isAuthenticated: false,
  user: undefined,
  loginWithRedirect: async () => {},
  logout: () => {},
  getAccessTokenSilently: async () => "",
  getIdTokenClaims: async () => undefined,
};

const AppAuthContext = createContext<AppAuthContextValue>(defaultAuthContext);

export function useAuth0(): AppAuthContextValue {
  return useContext(AppAuthContext);
}

function Auth0TokenSync({ children }: { children: React.ReactNode }) {
  const auth0 = useAuth0Raw();
  const { isAuthenticated, getAccessTokenSilently } = auth0;

  useEffect(() => {
    if (isAuthenticated) {
      setAuth0TokenGetter(async () => {
        try {
          const config = getAuth0Config();
          return await getAccessTokenSilently({
            authorizationParams: config?.audience
              ? { audience: config.audience, scope: "openid profile email offline_access" }
              : { scope: "openid profile email offline_access" },
          });
        } catch (err) {
          console.warn("Silent token fetch warning:", err);
          return null;
        }
      });
    } else {
      setAuth0TokenGetter(null);
    }
  }, [isAuthenticated, getAccessTokenSilently]);

  const value = useMemo<AppAuthContextValue>(
    () => ({
      isConfigured: true,
      isLoading: auth0.isLoading,
      isAuthenticated: auth0.isAuthenticated,
      user: auth0.user,
      loginWithRedirect: auth0.loginWithRedirect as (options?: unknown) => Promise<void>,
      logout: auth0.logout as (options?: unknown) => void,
      getAccessTokenSilently: auth0.getAccessTokenSilently as (
        options?: unknown,
      ) => Promise<string>,
      getIdTokenClaims: auth0.getIdTokenClaims as () => Promise<
        Record<string, unknown> | undefined
      >,
    }),
    [
      auth0.isLoading,
      auth0.isAuthenticated,
      auth0.user,
      auth0.loginWithRedirect,
      auth0.logout,
      auth0.getAccessTokenSilently,
      auth0.getIdTokenClaims,
    ],
  );

  return <AppAuthContext.Provider value={value}>{children}</AppAuthContext.Provider>;
}

export function Auth0ProviderWrapper({ children }: { children: React.ReactNode }) {
  const config = useMemo(() => getAuth0Config(), []);

  if (!config) {
    return <AppAuthContext.Provider value={defaultAuthContext}>{children}</AppAuthContext.Provider>;
  }

  return (
    <Auth0Provider
      domain={config.domain}
      clientId={config.clientId}
      authorizationParams={{
        redirect_uri: config.redirectUri,
        ...(config.audience ? { audience: config.audience } : {}),
        scope: "openid profile email offline_access",
      }}
      // Security: Store tokens in localstorage with Refresh Token Rotation (RTR) and fallback
      cacheLocation="localstorage"
      useRefreshTokens={true}
      useRefreshTokensFallback={true}
    >
      <Auth0TokenSync>{children}</Auth0TokenSync>
    </Auth0Provider>
  );
}
