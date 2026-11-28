import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Link,
  Outlet,
  createRootRouteWithContext,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { AppSidebar } from "@/components/app-shell";
import { Toaster } from "@/components/ui/sonner";

// SPA root route. Document <head>, <html> and <body> now live in index.html
// (the previous version used TanStack Start's shellComponent/HeadContent/
// Scripts, which only exist in an SSR build).
function NotFoundComponent() {
  return (
    <div className="min-app-frame flex items-center justify-center px-4">
      <div className="max-w-md text-center">
        <div className="mb-4 font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground">
          signal lost
        </div>
        <h1 className="text-7xl font-black tracking-tighter">404</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          This route doesn't exist on the console.
        </p>
        <Link
          to="/"
          className="mt-6 inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:brightness-110"
        >
          Return to overview
        </Link>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: { error: Error; reset: () => void }) {
  console.error(error);
  const router = useRouter();

  return (
    <div className="min-app-frame flex items-center justify-center px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight">Console error</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Something crashed on this pane. Try again or return to overview.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:brightness-110"
          >
            Retry
          </button>
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md border border-border bg-surface px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Overview
          </Link>
        </div>
      </div>
    </div>
  );
}

/**
 * Cổng đăng nhập + khung layout.
 *
 * - Chưa có API key -> đẩy sang /login (kèm ?redirect= để quay lại đúng trang),
 *   thay vì ném người dùng vào /settings như bản cũ.
 * - /login render trần, không có sidebar.
 * - Khung app: `h-screen overflow-hidden` để SIDEBAR ĐỨNG YÊN, chỉ <main> cuộn.
 */
import { Auth0ProviderWrapper, getAuth0Config, useAuth0 } from "@/lib/auth0";
import { hasAnyAuthCredential, hasApiKeyCredential, setExplicitAuth0Token } from "@/lib/auth-token";

function RootContent() {
  const { queryClient } = Route.useRouteContext();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const auth0 = useAuth0();
  const auth0Configured = auth0.isConfigured;
  const isAuth0Loading = auth0.isLoading;
  const isAuth0Authenticated = auth0.isAuthenticated;
  const { getAccessTokenSilently, getIdTokenClaims, user: auth0User } = auth0;

  const [tokenHydrated, setTokenHydrated] = useState(!auth0Configured || hasAnyAuthCredential());
  const isLoginRoute = pathname === "/login";
  // Single-user API key counts as a valid session even when Auth0 is dormant.
  const hasAuth = isAuth0Authenticated || hasAnyAuthCredential();

  // Hydrate Auth0 access token once per session state change (never on every route change)
  useEffect(() => {
    if (!auth0Configured || !isAuth0Authenticated) {
      if (!isAuth0Authenticated) setTokenHydrated(!auth0Configured || hasAnyAuthCredential());
      return;
    }

    let active = true;
    const config = getAuth0Config();
    Promise.all([
      getAccessTokenSilently({
        authorizationParams: config?.audience
          ? { audience: config.audience, scope: "openid profile email offline_access" }
          : { scope: "openid profile email offline_access" },
      }),
      getIdTokenClaims?.().catch(() => undefined),
    ])
      .then(([token, idClaims]) => {
        if (active && token) {
          const rawIdToken = (idClaims as Record<string, unknown> | undefined)?.__raw as
            string | undefined;
          const userEmail = (auth0User?.email ||
            (idClaims as Record<string, unknown> | undefined)?.email) as string | undefined;
          setExplicitAuth0Token(token, rawIdToken, userEmail);
          setTokenHydrated(true);
        }
      })
      .catch((err) => {
        console.warn("Auth0 token fetch error:", err);
        if (active) {
          if (!hasApiKeyCredential()) setExplicitAuth0Token(null);
          const currentPath = typeof window !== "undefined" ? window.location.pathname : "/";
          if (currentPath !== "/login") {
            void navigate({
              to: "/login",
              replace: true,
              search: { redirect: currentPath } as never,
            });
          }
        }
      });

    return () => {
      active = false;
    };
  }, [
    auth0Configured,
    isAuth0Authenticated,
    getAccessTokenSilently,
    getIdTokenClaims,
    auth0User?.email,
    navigate,
  ]);

  useEffect(() => {
    if (isLoginRoute || isAuth0Loading) return;
    if (!hasAuth) {
      void navigate({
        to: "/login",
        replace: true,
        search: { redirect: pathname } as never,
      });
    }
  }, [hasAuth, isLoginRoute, isAuth0Loading, pathname, navigate]);

  return (
    <QueryClientProvider client={queryClient}>
      {isLoginRoute ? (
        <Outlet />
      ) : isAuth0Loading || (isAuth0Authenticated && !tokenHydrated) ? (
        <div className="min-app-frame grid place-items-center bg-background">
          <div className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground animate-pulse">
            authorizing session…
          </div>
        </div>
      ) : !hasAuth ? (
        <div className="min-app-frame grid place-items-center bg-background">
          <div className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground">
            checking session…
          </div>
        </div>
      ) : (
        <div className="app-frame flex w-full overflow-hidden">
          <AppSidebar />
          <main className="flex min-w-0 flex-1 flex-col overflow-y-auto">
            <Outlet />
          </main>
        </div>
      )}
      <Toaster position="bottom-right" closeButton richColors />
    </QueryClientProvider>
  );
}

function RootComponent() {
  return (
    <Auth0ProviderWrapper>
      <RootContent />
    </Auth0ProviderWrapper>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});
