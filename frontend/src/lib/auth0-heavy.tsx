/* Lazy chunk: only fetched when Auth0 is actually configured. */
import React, { useEffect, useMemo } from "react";
import { Auth0Provider, useAuth0 as useAuth0Raw } from "@auth0/auth0-react";

import { setAuth0TokenGetter } from "./auth-token";
import {
  AppAuthContext,
  getAuth0Config,
  type AppAuthContextValue,
  type Auth0Config,
} from "./auth0-shared";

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

export default function Auth0ProviderInner({
  config,
  children,
}: {
  config: Auth0Config;
  children: React.ReactNode;
}) {
  return (
    <Auth0Provider
      domain={config.domain}
      clientId={config.clientId}
      authorizationParams={{
        redirect_uri: config.redirectUri,
        ...(config.audience ? { audience: config.audience } : {}),
        scope: "openid profile email offline_access",
      }}
      cacheLocation="localstorage"
      useRefreshTokens={true}
      useRefreshTokensFallback={true}
    >
      <Auth0TokenSync>{children}</Auth0TokenSync>
    </Auth0Provider>
  );
}
