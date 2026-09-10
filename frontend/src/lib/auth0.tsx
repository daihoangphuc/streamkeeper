import React, { useEffect, useMemo } from "react";
import { Auth0Provider, useAuth0 } from "@auth0/auth0-react";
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

function Auth0TokenSync({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, getAccessTokenSilently } = useAuth0();

  useEffect(() => {
    if (isAuthenticated) {
      setAuth0TokenGetter(async () => {
        try {
          const config = getAuth0Config();
          return await getAccessTokenSilently({
            authorizationParams: config?.audience ? { audience: config.audience } : undefined,
          });
        } catch {
          return null;
        }
      });
    } else {
      setAuth0TokenGetter(null);
    }
  }, [isAuthenticated, getAccessTokenSilently]);

  return <>{children}</>;
}

export function Auth0ProviderWrapper({ children }: { children: React.ReactNode }) {
  const config = useMemo(() => getAuth0Config(), []);

  if (!config) {
    return <>{children}</>;
  }

  return (
    <Auth0Provider
      domain={config.domain}
      clientId={config.clientId}
      authorizationParams={{
        redirect_uri: config.redirectUri,
        ...(config.audience ? { audience: config.audience } : {}),
        scope: "openid profile email",
      }}
      // Security: Store tokens in localstorage with Refresh Token Rotation (RTR) for seamless reload
      cacheLocation="localstorage"
      useRefreshTokens={true}
    >
      <Auth0TokenSync>{children}</Auth0TokenSync>
    </Auth0Provider>
  );
}

export { useAuth0 };
