import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Link,
  Outlet,
  createRootRouteWithContext,
  redirect,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect, useState, useSyncExternalStore } from "react";

import { AppSidebar } from "@/components/app-shell";
import { Toaster } from "@/components/ui/sonner";
import { apiKeyStore } from "@/lib/api-key-store";
import { getTheme } from "@/lib/theme";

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
import { Auth0ProviderWrapper, getAuth0Config, isAuth0Configured, useAuth0 } from "@/lib/auth0";
import { setExplicitAuth0Token } from "@/lib/auth-token";

function RootContent() {
  const { queryClient } = Route.useRouteContext();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const auth0Configured = isAuth0Configured();

  let isAuth0Loading = false;
  let isAuth0Authenticated = false;
  let auth0Client: ReturnType<typeof useAuth0> | null = null;

  if (auth0Configured) {
    try {
      auth0Client = useAuth0();
      isAuth0Loading = auth0Client.isLoading;
      isAuth0Authenticated = auth0Client.isAuthenticated;
    } catch {
      // Fallback if context not available
    }
  }

  const [tokenHydrated, setTokenHydrated] = useState(!auth0Configured);

  const apiKey = useSyncExternalStore(
    apiKeyStore.subscribe,
    apiKeyStore.getSnapshot,
    apiKeyStore.getServerSnapshot,
  );

  const isLoginRoute = pathname === "/login";
  const hasAuth = isAuth0Authenticated || !!apiKey;

  // Hydrate Auth0 access token into memory before queries fire
  useEffect(() => {
    if (!auth0Configured || !isAuth0Authenticated || !auth0Client) {
      if (!isAuth0Authenticated) setTokenHydrated(!auth0Configured);
      return;
    }

    let active = true;
    const config = getAuth0Config();
    auth0Client
      .getAccessTokenSilently({
        authorizationParams: config?.audience ? { audience: config.audience } : undefined,
      })
      .then((token) => {
        if (active && token) {
          setExplicitAuth0Token(token);
          setTokenHydrated(true);
        }
      })
      .catch((err) => {
        console.error("Auth0 token fetch error:", err);
        if (active) setTokenHydrated(true);
      });

    return () => {
      active = false;
    };
  }, [auth0Configured, isAuth0Authenticated, auth0Client]);

  // Đồng bộ class sáng/tối ngay khi mount
  useEffect(() => {
    getTheme();
  }, []);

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

  if (isLoginRoute) {
    return (
      <QueryClientProvider client={queryClient}>
        <Outlet />
        <Toaster position="bottom-right" closeButton richColors />
      </QueryClientProvider>
    );
  }

  if (isAuth0Loading || (isAuth0Authenticated && !tokenHydrated && !apiKey)) {
    return (
      <div className="min-app-frame grid place-items-center bg-background">
        <div className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground animate-pulse">
          authorizing session…
        </div>
      </div>
    );
  }

  if (!hasAuth) {
    return (
      <div className="min-app-frame grid place-items-center bg-background">
        <div className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground">
          checking session…
        </div>
      </div>
    );
  }

  return (
    <QueryClientProvider client={queryClient}>
      <div className="app-frame flex w-full overflow-hidden">
        <AppSidebar />
        <main className="flex min-w-0 flex-1 flex-col overflow-y-auto">
          <Outlet />
        </main>
      </div>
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
  beforeLoad: ({ location }) => {
    // Only redirect early if Auth0 is not configured and no API key exists.
    // If Auth0 is configured, let Auth0Provider process the PKCE redirect URL query params.
    if (!isAuth0Configured()) {
      const key = apiKeyStore.getSnapshot();
      if (!key && location.pathname !== "/login") {
        throw redirect({
          to: "/login",
          search: { redirect: location.pathname },
        });
      }
    }
  },
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});
