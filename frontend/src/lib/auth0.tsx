/* eslint-disable react-refresh/only-export-components -- config getters/hooks consumed across the app */
/* Public Auth0 API. The heavy library is in a lazy chunk (auth0-heavy.tsx):
 * deployments without VITE_AUTH0_* never download @auth0/auth0-react. */
import React, { Suspense, lazy, useEffect, useMemo } from "react";

import { initBffSession, useBffSession } from "./bff-auth";
import {
  AppAuthContext,
  defaultAuthContext,
  getAuth0Config,
  type Auth0Config,
} from "./auth0-shared";

export {
  isAuth0Configured,
  useAuth0,
  getAuth0Config,
  defaultAuthContext,
  type AppAuthContextValue,
  type Auth0Config,
} from "./auth0-shared";

const Auth0ProviderInner = lazy(() => import("./auth0-heavy"));

export function Auth0ProviderWrapper({ children }: { children: React.ReactNode }) {
  const config = useMemo<Auth0Config | null>(() => getAuth0Config(), []);
  const bff = useBffSession();

  useEffect(() => {
    void initBffSession();
  }, []);

  // Wait for /bff/session probe so Edge BFF deployments never fetch the 208 KB @auth0/auth0-react chunk.
  if (!config || !bff.checked || bff.enabled) {
    return <AppAuthContext.Provider value={defaultAuthContext}>{children}</AppAuthContext.Provider>;
  }

  return (
    <Suspense fallback={children}>
      <Auth0ProviderInner config={config}>{children}</Auth0ProviderInner>
    </Suspense>
  );
}
