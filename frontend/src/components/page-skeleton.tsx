import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";

/**
 * Thanh tiến độ mảnh trên cùng màn hình mỗi khi chuyển menu hoặc nạp lazy chunk.
 * Kết hợp trạng thái pending của TanStack Router + hiệu ứng lướt ngắn khi đổi pathname.
 */
export function RouteProgressBar() {
  const { pathname, isPending } = useRouterState({
    select: (s) => ({
      pathname: s.location.pathname,
      isPending: s.isLoading || s.status === "pending",
    }),
  });
  const prevPathRef = useRef(pathname);
  const [navPulse, setNavPulse] = useState(false);

  useEffect(() => {
    if (prevPathRef.current === pathname) return;
    prevPathRef.current = pathname;
    setNavPulse(true);
    const timer = window.setTimeout(() => setNavPulse(false), 260);
    return () => window.clearTimeout(timer);
  }, [pathname]);

  const active = isPending || navPulse;

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none fixed inset-x-0 top-0 z-50 h-0.5 overflow-hidden bg-primary/15 transition-opacity duration-200",
        active ? "opacity-100" : "opacity-0",
      )}
    >
      <div className="sk-route-bar h-full w-full bg-primary shadow-[0_0_8px_var(--color-primary)]" />
    </div>
  );
}

/**
 * Skeleton chuẩn cho nội dung trang khi lazy chunk đang tải hoặc AdminGuard đang xác minh.
 */
export function RoutePageSkeleton({ label }: { label?: string }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col" role="status" aria-busy="true">
      <div className="flex h-16 shrink-0 items-center justify-between gap-3 border-b border-border bg-background/85 px-4 sm:px-8 lg:h-20">
        <div className="flex items-center gap-3">
          <div className="sk-shimmer h-9 w-9 rounded-md lg:hidden" />
          <div className="space-y-1.5">
            <div className="sk-shimmer h-5 w-32 rounded sm:w-44" />
            <div className="sk-shimmer h-3 w-48 rounded sm:w-64" />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="sk-shimmer h-9 w-9 rounded-md" />
          <div className="sk-shimmer h-9 w-9 rounded-md" />
        </div>
      </div>

      <div className="page-container">
        {label ? <div className="section-eyebrow">{label}</div> : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="panel space-y-3 p-4">
              <div className="flex items-center justify-between">
                <div className="sk-shimmer h-3 w-20 rounded" />
                <div className="sk-shimmer h-4 w-4 rounded" />
              </div>
              <div className="sk-shimmer h-8 w-24 rounded" />
              <div className="sk-shimmer h-3 w-32 rounded" />
            </div>
          ))}
        </div>

        <div className="panel space-y-3 p-4 sm:p-5">
          <div className="flex items-center justify-between gap-3">
            <div className="sk-shimmer h-4 w-40 rounded" />
            <div className="sk-shimmer h-7 w-24 rounded-md" />
          </div>
          <div className="space-y-2.5 pt-2">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="sk-shimmer h-12 w-full rounded-md" />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Skeleton toàn khung ứng dụng (Sidebar + Topbar + Content) khi khởi động/kiểm tra phiên.
 */
export function AppShellSkeleton({ label }: { label?: string }) {
  return (
    <div className="app-frame flex w-full overflow-hidden bg-background">
      <aside
        aria-hidden="true"
        className="hidden h-full w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar lg:flex"
      >
        <div className="flex h-20 shrink-0 items-center border-b border-sidebar-border px-4">
          <div className="sk-shimmer h-8 w-36 rounded-md" />
        </div>
        <div className="flex-1 space-y-2 p-3">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="sk-shimmer h-9 w-full rounded-md" />
          ))}
        </div>
        <div className="flex shrink-0 items-center justify-between border-t border-sidebar-border p-3">
          <div className="sk-shimmer h-9 w-9 rounded-md" />
          <div className="sk-shimmer h-3 w-16 rounded" />
          <div className="sk-shimmer h-9 w-9 rounded-md" />
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <RoutePageSkeleton label={label} />
      </main>
    </div>
  );
}
