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
import { useEffect, useSyncExternalStore } from "react";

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
function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  const apiKey = useSyncExternalStore(
    apiKeyStore.subscribe,
    apiKeyStore.getSnapshot,
    apiKeyStore.getServerSnapshot,
  );

  const isLoginRoute = pathname === "/login";

  // Đồng bộ class sáng/tối ngay khi mount (index.html đã set trước đó để tránh nhấp nháy).
  useEffect(() => {
    getTheme();
  }, []);

  useEffect(() => {
    if (isLoginRoute || apiKey) return;
    void navigate({
      to: "/login",
      replace: true,
      search: { redirect: pathname } as never,
    });
  }, [apiKey, isLoginRoute, pathname, navigate]);

  if (isLoginRoute) {
    return (
      <QueryClientProvider client={queryClient}>
        <Outlet />
        <Toaster position="bottom-right" closeButton richColors />
      </QueryClientProvider>
    );
  }

  if (!apiKey) {
    // Đang chuyển hướng sang /login: giữ một khung trống thay vì nháy nội dung 401.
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
      {/* Toast host: every mutation reports success/failure here. */}
      <Toaster position="bottom-right" closeButton richColors />
    </QueryClientProvider>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  beforeLoad: ({ location }) => {
    const key = apiKeyStore.getSnapshot();
    if (!key && location.pathname !== "/login") {
      throw redirect({
        to: "/login",
        search: { redirect: location.pathname },
      });
    }
  },
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});
