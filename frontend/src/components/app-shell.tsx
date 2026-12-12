import { Link, useRouterState } from "@tanstack/react-router";
import { useContext, useState, useSyncExternalStore } from "react";
import {
  Activity,
  BookOpen,
  Compass,
  DollarSign,
  Gauge,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Radio,
  Server,
  Settings,
  ShieldCheck,
  Users,
  Webhook,
  Film,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { LangToggle, SidebarLogout, ThemeToggle, UserAccountMenu } from "@/components/user-menu";
import { type I18nKey, useT } from "@/lib/i18n";
import { useCurrentUser } from "@/lib/use-current-user";
import { UserShellContext } from "@/lib/user-shell-context";

const NAV_DEFINITIONS: ReadonlyArray<{
  to: string;
  labelKey: I18nKey;
  icon: typeof Activity;
  adminOnly: boolean;
}> = [
  { to: "/dashboard", labelKey: "nav.overview", icon: Activity, adminOnly: false },
  { to: "/revenue", labelKey: "nav.revenue", icon: DollarSign, adminOnly: true },
  { to: "/discovery", labelKey: "nav.discovery", icon: Compass, adminOnly: false },
  { to: "/targets", labelKey: "nav.targets", icon: Radio, adminOnly: false },
  { to: "/recordings", labelKey: "nav.recordings", icon: Film, adminOnly: false },
  { to: "/nodes", labelKey: "nav.nodes", icon: Server, adminOnly: true },
  { to: "/proxies", labelKey: "nav.proxies", icon: ShieldCheck, adminOnly: true },
  { to: "/webhooks", labelKey: "nav.webhooks", icon: Webhook, adminOnly: true },
  { to: "/users", labelKey: "nav.users", icon: Users, adminOnly: true },
  { to: "/guide", labelKey: "nav.guide", icon: BookOpen, adminOnly: true },
  { to: "/system", labelKey: "nav.system", icon: Gauge, adminOnly: true },
  { to: "/settings", labelKey: "nav.settings", icon: Settings, adminOnly: true },
];

/** Trạng thái thu gọn sidebar được nhớ giữa các lần tải trang. */
const SIDEBAR_KEY = "streamkeeper.sidebar_collapsed";

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_KEY) === "1";
  } catch {
    return false;
  }
}

function SidebarNavList({
  collapsed = false,
  mobile = false,
  onNavigate,
}: {
  collapsed?: boolean;
  mobile?: boolean;
  onNavigate?: () => void;
}) {
  const tr = useT();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { isAdmin } = useCurrentUser();

  const items = NAV_DEFINITIONS.filter((item) => !item.adminOnly || isAdmin);

  return (
    <nav
      aria-label={tr("shell.navTitle")}
      className="flex-1 space-y-0.5 overflow-y-auto overscroll-y-contain p-3"
    >
      {items.map(({ to, labelKey, icon: Icon }) => {
        const label = tr(labelKey);
        const active = to === "/dashboard" ? pathname === "/dashboard" : pathname.startsWith(to);
        return (
          <Link
            key={to}
            to={to}
            title={collapsed ? label : undefined}
            aria-label={collapsed ? label : undefined}
            aria-current={active ? "page" : undefined}
            onClick={onNavigate}
            className={cn(
              "relative flex items-center gap-3 rounded-md text-sm transition-colors",
              mobile
                ? "min-h-11 px-3 py-2.5"
                : collapsed
                  ? "justify-center px-0 py-2"
                  : "px-3 py-2",
              active
                ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground before:absolute before:top-1/2 before:left-0 before:h-5 before:w-0.5 before:-translate-y-1/2 before:bg-primary"
                : "text-sidebar-foreground/75 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
            )}
          >
            <Icon className={cn("h-4 w-4 shrink-0", active && "text-primary")} aria-hidden="true" />
            {!collapsed ? <span className="flex-1 truncate">{label}</span> : null}
          </Link>
        );
      })}
    </nav>
  );
}

export function AppSidebar() {
  const tr = useT();
  const [collapsed, setCollapsed] = useState(readCollapsed);

  function toggleCollapsed() {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0");
      } catch {
        /* localStorage bị chặn: vẫn đổi được, chỉ không nhớ. */
      }
      return next;
    });
  }

  return (
    <aside
      className={cn(
        "hidden h-full shrink-0 flex-col overflow-hidden border-r border-sidebar-border bg-sidebar transition-[width] duration-200 ease-smooth lg:flex",
        collapsed ? "w-16" : "w-60",
      )}
    >
      <div
        className={cn(
          "flex h-20 shrink-0 items-center border-b border-sidebar-border",
          collapsed ? "justify-center px-0" : "px-4",
        )}
      >
        <Link
          to="/"
          aria-label="StreamKeeper"
          className="inline-flex items-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {collapsed ? (
            <img
              src="/logo-icon.svg"
              alt="StreamKeeper"
              width={36}
              height={36}
              decoding="async"
              className="h-9 w-9"
            />
          ) : (
            <img
              src="/logo.svg"
              alt="StreamKeeper"
              width={160}
              height={40}
              decoding="async"
              className="h-10 w-40"
            />
          )}
        </Link>
      </div>

      <SidebarNavList collapsed={collapsed} />

      {/* Chân sidebar: thu gọn/mở rộng + đăng xuất.
          Khi thu gọn, xếp dọc ngược lại để nút logout nằm TRÊN nút thu gọn. */}
      <div
        className={cn(
          "flex shrink-0 items-center gap-2 border-t border-sidebar-border p-3",
          collapsed && "flex-col-reverse",
        )}
      >
        <Button
          type="button"
          variant="outline"
          size="icon"
          onClick={toggleCollapsed}
          aria-label={collapsed ? tr("shell.expandSidebar") : tr("shell.collapseSidebar")}
          title={collapsed ? tr("shell.expandSidebar") : tr("shell.collapseSidebar")}
          className="h-9 w-9 shrink-0 border-sidebar-border bg-transparent text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground"
        >
          {collapsed ? (
            <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
          ) : (
            <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>
        {!collapsed ? (
          <span className="flex-1 truncate data-label">{tr("shell.session")}</span>
        ) : null}
        <SidebarLogout />
      </div>
    </aside>
  );
}

/**
 * Shared mobile drawer state so the Sheet stays mounted in __root.tsx across
 * route transitions instead of being unmounted mid-close when a route changes.
 */
let mobileNavOpen = false;
const mobileNavListeners = new Set<() => void>();

function setMobileNavOpen(next: boolean) {
  if (mobileNavOpen === next) return;
  mobileNavOpen = next;
  mobileNavListeners.forEach((cb) => cb());
}

function subscribeMobileNav(cb: () => void) {
  mobileNavListeners.add(cb);
  return () => {
    mobileNavListeners.delete(cb);
  };
}

function getMobileNavSnapshot() {
  return mobileNavOpen;
}

/**
 * Persistent mobile navigation drawer — mount once in __root.tsx next to AppSidebar
 * so tapping an uncached menu route closes smoothly without unmounting/flickering.
 */
export function MobileNavDrawer() {
  const tr = useT();
  const open = useSyncExternalStore(subscribeMobileNav, getMobileNavSnapshot, getMobileNavSnapshot);

  return (
    <Sheet open={open} onOpenChange={setMobileNavOpen}>
      <SheetContent
        side="left"
        className="flex w-72 max-w-[85vw] flex-col border-sidebar-border bg-sidebar p-0 overscroll-contain"
      >
        <SheetTitle className="sr-only">{tr("shell.navTitle")}</SheetTitle>
        <div className="flex h-16 shrink-0 items-center border-b border-sidebar-border px-4 sm:h-20">
          <img
            src="/logo.svg"
            alt="StreamKeeper"
            width={160}
            height={40}
            loading="lazy"
            decoding="async"
            className="h-9 w-auto max-w-[180px]"
          />
        </div>

        <SidebarNavList mobile onNavigate={() => setMobileNavOpen(false)} />

        <div className="safe-bottom flex shrink-0 items-center justify-between gap-2 border-t border-sidebar-border px-3 py-3">
          <span className="data-label">{tr("shell.session")}</span>
          <SidebarLogout />
        </div>
      </SheetContent>
    </Sheet>
  );
}

function MobileNavTrigger() {
  const tr = useT();
  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      aria-label={tr("shell.openNav")}
      onClick={() => setMobileNavOpen(true)}
      className="touch-44 h-9 w-9 shrink-0 text-muted-foreground lg:hidden"
    >
      <Menu className="h-4 w-4" aria-hidden="true" />
    </Button>
  );
}

export function Topbar({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
}) {
  const inUserShell = useContext(UserShellContext);

  if (inUserShell) {
    return (
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
        <div className="min-w-0 flex-1">
          <h1 className="page-header-title truncate">{title}</h1>
          {subtitle ? <p className="page-header-subtitle truncate">{subtitle}</p> : null}
        </div>
        {actions ? (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 sm:gap-2">
            {actions}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    // Mobile: 2 hàng — (Menu + Title + Lang/Theme) rồi (Actions).
    // Desktop (lg): vẫn 1 hàng như sidebar. `shrink-0` là BẮT BUỘC để không bị ép.
    <header className="sticky top-0 z-10 flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border bg-background/95 px-4 py-2.5 sm:gap-x-4 sm:px-8 md:bg-background/85 md:backdrop-blur lg:h-20 lg:flex-nowrap lg:py-0">
      <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3">
        <MobileNavTrigger />
        <div className="min-w-0 flex-1">
          <h1 className="page-header-title truncate">{title}</h1>
          {subtitle ? <p className="page-header-subtitle truncate">{subtitle}</p> : null}
        </div>
      </div>

      {/*
        `contents` trên mobile đưa Lang/Theme/Avatar thẳng vào flex của <header> nên chúng
        nằm hàng 1 cạnh tiêu đề; cụm actions có w-full tự xuống hàng 2.
        Từ lg cụm này là flex bình thường: actions rồi Lang/Theme/Avatar ở góc phải.
      */}
      <div className="contents lg:flex lg:w-auto lg:shrink-0 lg:items-center lg:gap-2">
        <LangToggle />
        <ThemeToggle />
        <UserAccountMenu />
        {actions ? (
          <div className="order-last flex w-full min-w-0 flex-wrap items-center justify-end gap-1.5 sm:gap-2 lg:order-first lg:w-auto lg:flex-nowrap">
            {actions}
          </div>
        ) : null}
      </div>
    </header>
  );
}
