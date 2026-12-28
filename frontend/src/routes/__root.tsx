import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Link,
  Outlet,
  createRootRouteWithContext,
  useNavigate,
  useRouter,
  useRouterState,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { Suspense, lazy, useEffect, useState } from "react";

import { AuroraBackground } from "@/components/aurora-background";
import { MobileCarouselNav, type MobileCarouselRole } from "@/components/mobile-carousel-nav";
import {
  PublicContentSkeleton,
  RoutePageSkeleton,
  RouteProgressBar,
  WorkspaceBootSkeleton,
} from "@/components/page-skeleton";
import { PublicPageShell } from "@/components/public-page-shell";
import { Button } from "@/components/ui/button";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { isAdminOnlyPath } from "@/lib/admin-routes";
import { stripTrailingSlashes } from "@/lib/api-client";
import { useLocalAuthCredential } from "@/lib/use-public-auth";
import { isBffLoggingOut, useBffSelector } from "@/lib/bff-auth";
import { isRtlLang, useLang, useT } from "@/lib/i18n";
import { getLocalizedLandingPath, resolveSeoLandingPath } from "@/lib/seo-locales";
import { readUiBootHint } from "@/lib/ui-boot-hint";
import { useCurrentUser } from "@/lib/use-current-user";

const LazyAppSidebar = lazy(() =>
  import("@/components/app-shell").then((m) => ({ default: m.AppSidebar })),
);
const LazyMobileNavDrawer = lazy(() =>
  import("@/components/app-shell").then((m) => ({ default: m.MobileNavDrawer })),
);
const LazyLiveEventsBridge = lazy(() => import("@/components/live-events-bridge"));
const LazyPrivacyConsentGate = lazy(() =>
  import("@/components/privacy-consent-gate").then((m) => ({ default: m.PrivacyConsentGate })),
);
const LazyToaster = lazy(() =>
  import("@/components/ui/sonner").then((m) => ({ default: m.Toaster })),
);

// SPA root route. Document <head>, <html> and <body> now live in index.html
// (the previous version used TanStack Start's shellComponent/HeadContent/
// Scripts, which only exist in an SSR build).
function NotFoundComponent() {
  const tr = useT();
  const lang = useLang();
  const homePath = getLocalizedLandingPath(lang);
  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="min-app-frame relative flex items-center justify-center overflow-hidden bg-background px-4 focus:outline-none"
    >
      <AuroraBackground variant="hero" />
      <div className="panel-glass relative z-10 w-full max-w-md p-8 text-center">
        <div className="mx-auto mb-4 inline-flex items-center gap-1.5 rounded-full border border-coral-border bg-coral-soft px-3 py-1 text-xs font-semibold text-coral-text">
          {tr("notFound.eyebrow")}
        </div>
        <h1 className="font-display text-7xl font-bold tracking-[-0.04em] text-primary-display">
          {tr("notFound.title")}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
          {tr("notFound.description")}
        </p>
        <Button asChild size="lg" className="mt-6">
          <Link to={homePath as "/"}>{tr("notFound.action")}</Link>
        </Button>
      </div>
    </main>
  );
}

function ErrorComponent({ error, reset }: ErrorComponentProps) {
  console.error(error);
  const router = useRouter();
  const tr = useT();
  const lang = useLang();
  const homePath = getLocalizedLandingPath(lang);

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="min-app-frame relative flex items-center justify-center overflow-hidden bg-background px-4 focus:outline-none"
    >
      <AuroraBackground variant="hero" />
      <div className="panel-glass relative z-10 w-full max-w-md p-8 text-center">
        <h1 className="font-display text-xl font-bold tracking-[-0.02em]">
          {tr("errorBoundary.title")}
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">{tr("errorBoundary.description")}</p>
        <div className="mt-6 flex flex-wrap justify-center gap-2.5">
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
            <Link to={homePath as "/"}>{tr("errorBoundary.overview")}</Link>
          </Button>
        </div>
      </div>
    </main>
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
      className={`hidden h-full shrink-0 border-e border-sidebar-border bg-sidebar lg:flex ${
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
    resolveSeoLandingPath(pathname) !== null ||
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
  const lang = useLang();
  const isRtl = isRtlLang(lang);
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => normalizePathname(s.location.pathname) });
  const resolvedPathname = useRouterState({
    select: (s) => normalizePathname(s.resolvedLocation?.pathname ?? s.location.pathname),
  });
  const isPublicRoute = isPublicPath(pathname);
  const isPublicResolvedRoute = isPublicPath(resolvedPathname);
  const bootHint = readUiBootHint();
  const hasLocalCred = useLocalAuthCredential();
  const bffKey = useBffSelector((s) => {
    if (isPublicRoute && pathname !== "/login" && !bootHint?.authenticated && !hasLocalCred) {
      return s.enabled && s.authenticated ? "1:1:1" : "public-guest";
    }
    return `${s.checked ? 1 : 0}:${s.enabled ? 1 : 0}:${s.authenticated ? 1 : 0}`;
  });
  const bffChecked = bffKey === "public-guest" ? false : bffKey[0] === "1";
  const bffEnabled = bffKey === "public-guest" ? false : bffKey[2] === "1";
  const bffAuthenticated = bffKey === "public-guest" ? false : bffKey[4] === "1";

  // Single-user API key counts as a valid session when Edge BFF is inactive.
  const hasAuth = bffEnabled ? bffAuthenticated : hasLocalCred;
  const optimisticAuthed =
    hasAuth || (!bffChecked && (Boolean(bootHint?.authenticated) || hasLocalCred));
  const authReady = bffChecked && hasAuth;
  // Warm /api/v1/users/me immediately when bootHint indicates an existing session.
  const currentUser = useCurrentUser({
    enabled: authReady || (!bffChecked && Boolean(bootHint?.authenticated)),
  });
  const roleKnown =
    Boolean(currentUser.data) || Boolean(bootHint?.authenticated) || currentUser.isError;
  useDocumentTitle({ isAdmin: currentUser.isAdmin });

  useEffect(() => {
    if (!bffChecked || isPublicRoute) return;
    if (!hasAuth) {
      void navigate({
        to: "/login",
        replace: true,
        search: isBffLoggingOut() ? undefined : ({ redirect: pathname } as never),
      });
    }
  }, [bffChecked, hasAuth, isPublicRoute, pathname, navigate]);

  const isBlockedAdminRoute = !currentUser.isAdmin && isAdminOnlyPath(pathname);

  // Regular users use the horizontal PublicPageShell and are immediately redirected
  // off every Admin-only path before any Admin route chunk or guard message renders.
  useEffect(() => {
    if ((authReady || Boolean(bootHint?.authenticated)) && roleKnown && isBlockedAdminRoute) {
      void navigate({ to: "/targets", replace: true });
    }
  }, [authReady, bootHint?.authenticated, roleKnown, isBlockedAdminRoute, navigate]);

  const unauthedConfirmed = bffChecked && !hasAuth;
  const readyToRenderWorkspace =
    !unauthedConfirmed && optimisticAuthed && roleKnown && !isBlockedAdminRoute;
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

  const mobileNavRole: MobileCarouselRole | null =
    resolvedPathname === "/login"
      ? "public"
      : readyToRenderWorkspace
        ? currentUser.isAdmin
          ? "admin"
          : "user"
        : isPublicResolvedRoute
          ? "public"
          : null;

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
            {isBlockedAdminRoute ? <PublicContentSkeleton /> : <Outlet />}
          </Suspense>
        </PublicPageShell>
      ) : !readyToRenderWorkspace ? (
        <WorkspaceBootSkeleton label={!bffChecked ? tr("auth.checking") : tr("auth.authorizing")} />
      ) : (
        <div dir="ltr" className="app-frame relative flex w-full overflow-clip bg-background">
          <AuroraBackground variant="workspace" scoped />
          <a
            href="#main-content"
            className="sr-only focus:not-sr-only focus:fixed focus:start-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary-fill focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-fill-foreground focus:outline-none focus:ring-2 focus:ring-ring"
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
            data-scroll-restoration-id="main-content"
            tabIndex={-1}
            className="relative z-10 flex min-w-0 flex-1 flex-col overflow-y-auto overscroll-y-contain focus:outline-none"
          >
            <Suspense fallback={<RoutePageSkeleton />}>
              <div key={resolvedPathname} className="sk-page-enter flex min-w-0 flex-1 flex-col">
                <Outlet />
              </div>
            </Suspense>
          </main>
        </div>
      )}
      {mobileNavRole ? <MobileCarouselNav role={mobileNavRole} /> : null}
      {currentUser.user && !currentUser.isAdmin && currentUser.requiresPrivacyConsent ? (
        <Suspense fallback={null}>
          <LazyPrivacyConsentGate />
        </Suspense>
      ) : null}
      {toasterReady ? (
        <Suspense fallback={null}>
          <LazyToaster
            position={isRtl ? "bottom-left" : "bottom-right"}
            mobileOffset={{ bottom: "112px" }}
            closeButton
            richColors
          />
        </Suspense>
      ) : null}
    </>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  return (
    <QueryClientProvider client={queryClient}>
      <RootContent />
    </QueryClientProvider>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});
