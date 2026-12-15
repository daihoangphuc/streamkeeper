import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

/**
 * Thanh tiến độ mảnh trên cùng màn hình mỗi khi chuyển menu hoặc nạp lazy chunk.
 * Kết hợp trạng thái pending của TanStack Router + hiệu ứng lướt ngắn khi đổi pathname.
 */
export function RouteProgressBar() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isPending = useRouterState({
    select: (s) => s.isLoading || s.status === "pending",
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
  if (!active) return null;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-x-0 top-0 z-50 h-0.5 overflow-hidden bg-primary-fill/20"
    >
      <div className="sk-route-bar h-full w-full bg-primary-fill shadow-[0_0_8px_var(--color-primary-fill)]" />
    </div>
  );
}

/**
 * Skeleton chuẩn cho nội dung trang khi lazy chunk tải chậm (>220ms) hoặc AdminGuard đang xác minh.
 */
export function RoutePageSkeleton({ label }: { label?: string }) {
  return (
    <div
      className="sk-fade-in flex min-w-0 flex-1 flex-col"
      role="status"
      aria-busy="true"
      aria-label={label ?? "Loading…"}
    >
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

        <div className="panel space-y-3 p-4 sm:p-5">
          <div className="flex items-center justify-between gap-3">
            <div className="sk-shimmer h-4 w-36 rounded" />
            <div className="sk-shimmer h-7 w-24 rounded-md" />
          </div>
          <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="sk-shimmer h-28 w-full rounded-md" />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Lightweight fallback inside PublicPageShell while a public route chunk loads
 * (no duplicate header and no infinite shimmer animations).
 */
export function PublicContentSkeleton({ label }: { label?: string }) {
  return (
    <div
      className="min-h-[60vh] space-y-6 py-4"
      role="status"
      aria-busy="true"
      aria-label={label ?? "Loading…"}
    >
      <div className="h-9 w-64 max-w-full rounded-md bg-surface-2" />
      <div className="h-44 w-full rounded-lg border border-border bg-surface-2/60" />
    </div>
  );
}

/**
 * Skeleton toàn khung ứng dụng (Sidebar + Topbar + Content) khi khởi động/kiểm tra phiên.
 */
export function AppShellSkeleton({ label }: { label?: string }) {
  return (
    <div
      className="app-frame relative flex w-full overflow-clip bg-background"
      role="status"
      aria-busy="true"
      aria-label={label ?? "Loading…"}
    >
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

/**
 * Skeleton nhẹ trung tính (header ngang + nội dung) khi đang xác định phiên & role,
 * tránh nháy khung sidebar Admin đối với user thường.
 */
export function WorkspaceBootSkeleton({ label }: { label?: string }) {
  return (
    <div
      className="min-app-frame flex w-full flex-col bg-background"
      role="status"
      aria-busy="true"
      aria-label={label ?? "Loading…"}
    >
      <header aria-hidden="true" className="border-b border-border bg-background/85">
        <div className="mx-auto flex h-16 w-full max-w-7xl items-center justify-between gap-3 px-4 sm:px-6 lg:h-20">
          <div className="flex items-center gap-6">
            <div className="sk-shimmer h-8 w-36 rounded-md" />
            <div className="hidden items-center gap-2 lg:flex">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="sk-shimmer h-7 w-16 rounded-md" />
              ))}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <div className="sk-shimmer h-9 w-9 rounded-md" />
            <div className="sk-shimmer h-9 w-9 rounded-md" />
          </div>
        </div>
      </header>
      <main className="flex-1">
        <div className="mx-auto w-full max-w-7xl space-y-4 px-4 py-6 sm:px-6 sm:py-8">
          {label ? <div className="section-eyebrow">{label}</div> : null}
          <div className="panel space-y-3 p-4 sm:p-5">
            <div className="sk-shimmer h-5 w-44 rounded" />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="sk-shimmer h-28 w-full rounded-md" />
              ))}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
