import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Link,
  Outlet,
  createRootRouteWithContext,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { Suspense, lazy, useEffect, useState } from "react";

import {
  PublicContentSkeleton,
  RoutePageSkeleton,
  RouteProgressBar,
  WorkspaceBootSkeleton,
} from "@/components/page-skeleton";
import { PublicPageShell } from "@/components/public-page-shell";
import { Button } from "@/components/ui/button";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { stripTrailingSlashes } from "@/lib/api-client";
import { Auth0ProviderWrapper, getAuth0Config, useAuth0 } from "@/lib/auth0";
import { hasAnyAuthCredential, hasApiKeyCredential, setExplicitAuth0Token } from "@/lib/auth-token";
import { useBffSelector } from "@/lib/bff-auth";
import { useT } from "@/lib/i18n";
import { readUiBootHint } from "@/lib/ui-boot-hint";
import { useCurrentUser } from "@/lib/use-current-user";

const LazyAppSidebar = lazy(() =>
  import("@/components/app-shell").then((m) => ({ default: m.AppSidebar })),
);
const LazyMobileNavDrawer = lazy(() =>
  import("@/components/app-shell").then((m) => ({ default: m.MobileNavDrawer })),
);
const LazyLiveEventsBridge = lazy(() => import("@/components/live-events-bridge"));
const LazyToaster = lazy(() =>
  import("@/components/ui/sonner").then((m) => ({ default: m.Toaster })),
);

// SPA root route. Document <head>, <html> and <body> now live in index.html
// (the previous version used TanStack Start's shellComponent/HeadContent/
// Scripts, which only exist in an SSR build).
function NotFoundComponent() {
  const tr = useT();
  return (
    <div className="min-app-frame flex items-center justify-center px-4">
      <div className="max-w-md text-center">
        <div className="section-eyebrow mb-4">{tr("notFound.eyebrow")}</div>
        <h1 className="text-7xl font-black tracking-tighter">{tr("notFound.title")}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{tr("notFound.description")}</p>
        <Button asChild className="mt-6">
          <Link to="/">{tr("notFound.action")}</Link>
        </Button>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: { error: Error; reset: () => void }) {
  console.error(error);
  const router = useRouter();
  const tr = useT();

  return (
    <div className="min-app-frame flex items-center justify-center px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight">{tr("errorBoundary.title")}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{tr("errorBoundary.description")}</p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <Button
            type="button"
            onClick={() => {
              router.invalidate();
              reset();
            }}
          >
            {tr("errorBoundary.retry")}
          </Button>
          <Button asChild variant="outline">
            <Link to="/">{tr("errorBoundary.overview")}</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}

function readSidebarCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem("streamkeeper.sidebar_collapsed") === "1";
  } catch {
    return false;
  }
}

/** Reserves the exact desktop sidebar width while LazyAppSidebar loads to prevent 0.178 CLS. */
function SidebarSkeletonFallback() {
  const collapsed = readSidebarCollapsed();
  return (
    <aside
      aria-hidden="true"
      className={`hidden h-full shrink-0 border-r border-sidebar-border bg-sidebar lg:flex ${
        collapsed ? "w-16" : "w-60"
      }`}
    />
  );
}

function normalizePathname(raw: string): string {
  return stripTrailingSlashes(raw) || "/";
}

function isPublicPath(pathname: string): boolean {
  return (
    pathname === "/" ||
    pathname === "/login" ||
    pathname === "/pricing" ||
    pathname === "/privacy" ||
    pathname === "/terms"
  );
}

/**
 * Cổng đăng nhập + khung layout.
 *
 * - Chưa có API key -> đẩy sang /login (kèm ?redirect= để quay lại đúng trang),
 *   thay vì ném người dùng vào /settings như bản cũ.
 * - /login render trần, không có sidebar.
 * - Giữ nguyên PublicPageShell qua cả route công khai lẫn workspace user thường
 *   dựa theo `resolvedLocation` để tránh tháo shell khi chunk lazy route đang tải.
 */
function RootContent() {
  const tr = useT();
  useDocumentTitle();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => normalizePathname(s.location.pathname) });
  const resolvedPathname = useRouterState({
    select: (s) => normalizePathname(s.resolvedLocation?.pathname ?? s.location.pathname),
  });
  const auth0 = useAuth0();
  const isPublicRoute = isPublicPath(pathname);
  const isPublicResolvedRoute = isPublicPath(resolvedPathname);
  const bootHint = readUiBootHint();
  const hasLocalCred = hasAnyAuthCredential();
  const bffKey = useBffSelector((s) => {
    if (
      isPublicRoute &&
      pathname !== "/login" &&
      !bootHint?.authenticated &&
      !auth0.isConfigured &&
      !hasLocalCred
    ) {
      return s.enabled && s.authenticated ? "1:1:1" : "public-guest";
    }
    return `${s.checked ? 1 : 0}:${s.enabled ? 1 : 0}:${s.authenticated ? 1 : 0}`;
  });
  const bffChecked = bffKey === "public-guest" ? false : bffKey[0] === "1";
  const bffEnabled = bffKey === "public-guest" ? false : bffKey[2] === "1";
  const bffAuthenticated = bffKey === "public-guest" ? false : bffKey[4] === "1";

  const auth0Configured = auth0.isConfigured && bffChecked && !bffEnabled;
  const isAuth0Loading = auth0Configured && auth0.isLoading;
  const isAuth0Authenticated = auth0Configured && auth0.isAuthenticated;
  const { getAccessTokenSilently, getIdTokenClaims, user: auth0User } = auth0;

  const [tokenHydrated, setTokenHydrated] = useState(!auth0Configured || hasLocalCred);
  // Single-user API key counts as a valid session even when OAuth is dormant.
  const hasAuth = bffEnabled ? bffAuthenticated : isAuth0Authenticated || hasLocalCred;
  const optimisticAuthed =
    hasAuth || (!bffChecked && (Boolean(bootHint?.authenticated) || hasLocalCred));
  const authReady =
    bffChecked && hasAuth && !isAuth0Loading && (!isAuth0Authenticated || tokenHydrated);
  // Warm /api/v1/users/me immediately when bootHint indicates an existing session.
  const currentUser = useCurrentUser({
    enabled: authReady || (!bffChecked && Boolean(bootHint?.authenticated)),
  });
  const roleKnown =
    Boolean(currentUser.data) || Boolean(bootHint?.authenticated) || currentUser.isError;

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
    if (!bffChecked || isPublicRoute || isAuth0Loading) return;
    if (!hasAuth) {
      void navigate({
        to: "/login",
        replace: true,
        search: { redirect: pathname } as never,
      });
    }
  }, [bffChecked, hasAuth, isPublicRoute, isAuth0Loading, pathname, navigate]);

  // Regular users use the horizontal PublicPageShell and must not stay on Admin /dashboard.
  useEffect(() => {
    if (
      (authReady || Boolean(bootHint?.authenticated)) &&
      roleKnown &&
      !currentUser.isAdmin &&
      pathname === "/dashboard"
    ) {
      void navigate({ to: "/targets", replace: true });
    }
  }, [authReady, bootHint?.authenticated, roleKnown, currentUser.isAdmin, pathname, navigate]);

  const unauthedConfirmed = bffChecked && !isAuth0Loading && !hasAuth;
  const readyToRenderWorkspace =
    !unauthedConfirmed &&
    optimisticAuthed &&
    roleKnown &&
    !(!currentUser.isAdmin && pathname === "/dashboard");
  const usePublicShell =
    resolvedPathname !== "/login" &&
    (isPublicResolvedRoute || (readyToRenderWorkspace && !currentUser.isAdmin));

  const liveEventsEnabled = !isPublicRoute && readyToRenderWorkspace;
  const [liveEventsMounted, setLiveEventsMounted] = useState(false);
  const [toasterReady, setToasterReady] = useState(
    () =>
      typeof window !== "undefined" &&
      (window.location.search.includes("checkout=") || window.location.search.includes("order=")),
  );

  // Defer SSE bridge startup until the browser is idle so EventSource setup
  // does not compete with initial Admin/workspace hydration and TBT.
  useEffect(() => {
    if (!liveEventsEnabled) {
      setLiveEventsMounted(false);
      return;
    }
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    let timerId: number | null = null;
    let idleId: number | null = null;
    if (typeof win.requestIdleCallback === "function") {
      idleId = win.requestIdleCallback(
        () => {
          idleId = null;
          setLiveEventsMounted(true);
        },
        { timeout: 1500 },
      );
    } else {
      timerId = window.setTimeout(() => {
        timerId = null;
        setLiveEventsMounted(true);
      }, 800);
    }
    return () => {
      if (idleId !== null) win.cancelIdleCallback?.(idleId);
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [liveEventsEnabled]);

  useEffect(() => {
    if (toasterReady) return;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    let scheduled = false;
    let deferredTimer: number | null = null;
    let idleId: number | null = null;
    const scheduleMount = () => {
      if (scheduled) return;
      scheduled = true;
      // Wait for browser idle after the interaction paints so mounting Sonner never adds to INP.
      if (typeof win.requestIdleCallback === "function") {
        idleId = win.requestIdleCallback(
          () => {
            idleId = null;
            setToasterReady(true);
          },
          { timeout: 1200 },
        );
      } else {
        deferredTimer = window.setTimeout(() => {
          deferredTimer = null;
          setToasterReady(true);
        }, 400);
      }
    };
    window.addEventListener("pointerup", scheduleMount, { once: true, passive: true });
    window.addEventListener("keydown", scheduleMount, { once: true, passive: true });
    const idleTimer = window.setTimeout(
      () => setToasterReady(true),
      liveEventsEnabled ? 1800 : 4500,
    );
    return () => {
      window.removeEventListener("pointerup", scheduleMount);
      window.removeEventListener("keydown", scheduleMount);
      window.clearTimeout(idleTimer);
      if (deferredTimer !== null) {
        window.clearTimeout(deferredTimer);
      }
      if (idleId !== null) {
        win.cancelIdleCallback?.(idleId);
      }
    };
  }, [liveEventsEnabled, toasterReady]);

  return (
    <>
      <RouteProgressBar />
      {liveEventsEnabled && liveEventsMounted ? (
        <Suspense fallback={null}>
          <LazyLiveEventsBridge />
        </Suspense>
      ) : null}
      {resolvedPathname === "/login" ? (
        <Suspense fallback={<RoutePageSkeleton />}>
          <Outlet />
        </Suspense>
      ) : usePublicShell ? (
        <PublicPageShell workspace={!isPublicResolvedRoute}>
          <Suspense fallback={<PublicContentSkeleton />}>
            <Outlet />
          </Suspense>
        </PublicPageShell>
      ) : !readyToRenderWorkspace ? (
        <WorkspaceBootSkeleton label={!bffChecked ? tr("auth.checking") : tr("auth.authorizing")} />
      ) : (
        <div className="app-frame flex w-full overflow-hidden">
          <a
            href="#main-content"
            className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          >
            {tr("shell.skipToContent")}
          </a>
          <Suspense fallback={<SidebarSkeletonFallback />}>
            <LazyAppSidebar />
          </Suspense>
          <Suspense fallback={null}>
            <LazyMobileNavDrawer />
          </Suspense>
          <main
            id="main-content"
            tabIndex={-1}
            className="flex min-w-0 flex-1 flex-col overflow-y-auto focus:outline-none"
          >
            <Suspense fallback={<RoutePageSkeleton />}>
              <Outlet />
            </Suspense>
          </main>
        </div>
      )}
      {toasterReady ? (
        <Suspense fallback={null}>
          <LazyToaster position="bottom-right" closeButton richColors />
        </Suspense>
      ) : null}
    </>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  return (
    <QueryClientProvider client={queryClient}>
      <Auth0ProviderWrapper>
        <RootContent />
      </Auth0ProviderWrapper>
    </QueryClientProvider>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});
