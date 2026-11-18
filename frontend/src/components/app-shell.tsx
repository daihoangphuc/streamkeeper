import { Link, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  Activity,
  Radio,
  Film,
  Compass,
  Webhook,
  Settings,
  Server,
  ShieldCheck,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  BookOpen,
  Users,
  Gauge,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { LangToggle, SidebarLogout, ThemeToggle } from "@/components/user-menu";
import { useLang } from "@/lib/i18n";
import { useCurrentUser } from "@/lib/use-current-user";

const navDefinitions = [
  { to: "/", labelVi: "Tổng quan", labelEn: "Overview", icon: Activity, adminOnly: false },
  { to: "/discovery", labelVi: "Khám phá", labelEn: "Discovery", icon: Compass, adminOnly: false },
  { to: "/targets", labelVi: "Targets", labelEn: "Targets", icon: Radio, adminOnly: false },
  { to: "/recordings", labelVi: "Bản ghi", labelEn: "Recordings", icon: Film, adminOnly: false },
  { to: "/nodes", labelVi: "Edge Nodes", labelEn: "Edge Nodes", icon: Server, adminOnly: true },
  {
    to: "/proxies",
    labelVi: "Proxies & Anti-Bot",
    labelEn: "Proxies & Anti-Bot",
    icon: ShieldCheck,
    adminOnly: true,
  },
  { to: "/webhooks", labelVi: "Webhooks", labelEn: "Webhooks", icon: Webhook, adminOnly: true },
  { to: "/users", labelVi: "Người dùng", labelEn: "Users", icon: Users, adminOnly: true },
  { to: "/guide", labelVi: "Hướng dẫn", labelEn: "User Guide", icon: BookOpen, adminOnly: true },
  { to: "/system", labelVi: "Hệ thống", labelEn: "System", icon: Gauge, adminOnly: true },
  { to: "/settings", labelVi: "Cài đặt", labelEn: "Settings", icon: Settings, adminOnly: true },
] as const;

/** Trạng thái thu gọn sidebar được nhỡ giữa các lần tải trang. */
const SIDEBAR_KEY = "streamkeeper.sidebar_collapsed";

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_KEY) === "1";
  } catch {
    return false;
  }
}

export function AppSidebar() {
  const lang = useLang();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [collapsed, setCollapsed] = useState(readCollapsed);

  function toggleCollapsed() {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0");
      } catch {
        /* localStorage bị chặn: vẫn đổi được, chỉ không nhỡ. */
      }
      return next;
    });
  }

  const { isAdmin } = useCurrentUser();

  const nav = navDefinitions
    .filter((item) => !item.adminOnly || isAdmin)
    .map((item) => ({
      to: item.to,
      label: lang === "vi" ? item.labelVi : item.labelEn,
      icon: item.icon,
    }));

  return (
    <aside
      className={cn(
        "hidden h-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar transition-[width] duration-200 lg:flex",
        collapsed ? "w-16" : "w-60",
      )}
    >
      <div
        className={cn(
          "flex h-20 shrink-0 items-center border-b border-sidebar-border",
          collapsed ? "justify-center px-0" : "px-4",
        )}
      >
        {collapsed ? (
          <img src="/logo-icon.svg" alt="StreamKeeper" className="h-9 w-9" />
        ) : (
          <img src="/logo.svg" alt="StreamKeeper" className="h-10 w-auto max-w-[200px]" />
        )}
      </div>

      <nav className="flex-1 space-y-0.5 overflow-y-auto p-3">
        {nav.map(({ to, label, icon: Icon }) => {
          const active = to === "/" ? pathname === "/" : pathname.startsWith(to);
          return (
            <Link
              key={to}
              to={to}
              title={collapsed ? label : undefined}
              className={cn(
                "relative flex items-center gap-3 rounded-md py-2 text-sm transition-colors",
                collapsed ? "justify-center px-0" : "px-3",
                active
                  ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground before:absolute before:top-1/2 before:left-0 before:h-5 before:w-0.5 before:-translate-y-1/2 before:bg-primary"
                  : "text-sidebar-foreground/70 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
              )}
            >
              <Icon className={cn("h-4 w-4 shrink-0", active ? "text-primary" : "")} />
              {!collapsed && <span className="flex-1">{label}</span>}
            </Link>
          );
        })}
      </nav>

      {/* Chân sidebar: thu gọn/mở rộng + đăng xuất (trước đây logout nằm trên topbar).
          Khi thu gọn, xếp dọc ngược lại để nút logout nằm TRÊN nút thu gọn. */}
      <div
        className={cn(
          "flex shrink-0 items-center gap-2 border-t border-sidebar-border p-3",
          collapsed ? "flex-col-reverse" : "",
        )}
      >
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-label={collapsed ? "Mở rộng sidebar" : "Thu gọn sidebar"}
          title={collapsed ? "Mở rộng sidebar" : "Thu gọn sidebar"}
          className="grid h-9 w-9 shrink-0 place-items-center rounded-md border border-sidebar-border text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
        >
          {collapsed ? (
            <PanelLeftOpen className="h-4 w-4" />
          ) : (
            <PanelLeftClose className="h-4 w-4" />
          )}
        </button>
        {!collapsed && <span className="flex-1 truncate data-label">session</span>}
        <SidebarLogout />
      </div>
    </aside>
  );
}

/**
 * Below `lg` the sidebar is hidden, so navigation lives in this drawer.
 * Without it the console had no way to change page on phones/tablets.
 */
function MobileNav() {
  const lang = useLang();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [open, setOpen] = useState(false);

  // Close the drawer whenever navigation happens.
  useEffect(() => setOpen(false), [pathname]);

  const { isAdmin } = useCurrentUser();

  const nav = navDefinitions
    .filter((item) => !item.adminOnly || isAdmin)
    .map((item) => ({
      to: item.to,
      label: lang === "vi" ? item.labelVi : item.labelEn,
      icon: item.icon,
    }));

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger
        aria-label="Mở menu điều hướng"
        className="touch-44 grid h-9 w-9 shrink-0 place-items-center rounded-md border border-border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground lg:hidden"
      >
        <Menu className="h-4 w-4" />
      </SheetTrigger>
      <SheetContent side="left" className="flex w-64 flex-col border-sidebar-border bg-sidebar p-0">
        <SheetTitle className="sr-only">Điều hướng StreamKeeper</SheetTitle>
        <div className="flex h-20 shrink-0 items-center border-b border-sidebar-border px-4">
          <img src="/logo.svg" alt="StreamKeeper" className="h-10 w-auto max-w-[200px]" />
        </div>

        <nav className="flex-1 space-y-0.5 overflow-y-auto p-3">
          {nav.map(({ to, label, icon: Icon }) => {
            const active = to === "/" ? pathname === "/" : pathname.startsWith(to);
            return (
              <Link
                key={to}
                to={to}
                onClick={() => setOpen(false)}
                className={cn(
                  "relative flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors",
                  active
                    ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground before:absolute before:top-1/2 before:left-0 before:h-5 before:w-0.5 before:-translate-y-1/2 before:bg-primary"
                    : "text-sidebar-foreground/70 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
                )}
              >
                <Icon className={cn("h-4 w-4", active ? "text-primary" : "")} />
                <span className="flex-1">{label}</span>
              </Link>
            );
          })}
        </nav>
        {/* Trên mobile topbar không còn logout nữa nên để ở đây. */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-sidebar-border p-3">
          <span className="data-label">session</span>
          <SidebarLogout />
        </div>
      </SheetContent>
    </Sheet>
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
  return (
    // Mobile: 2 hàng — (Menu + Title + Lang/Theme) rồi (Actions).
    // Desktop (lg): vẫn 1 hàng như sidebar. `shrink-0` là BẮT BUỘC để không bị ép.
    <header className="sticky top-0 z-10 flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border bg-background/80 px-4 py-2 backdrop-blur sm:gap-x-4 sm:px-8 lg:h-20 lg:flex-nowrap lg:py-0">
      <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
        <MobileNav />
        <div className="min-w-0 flex-1">
          <h1 className="page-header-title truncate">{title}</h1>
          {subtitle && <p className="page-header-subtitle truncate">{subtitle}</p>}
        </div>
      </div>

      {/*
        `contents` trên mobile đưa Lang/Theme thẳng vào flex của <header> nên chúng
        nằm hàng 1 cạnh tiêu đề; cụm actions có w-full tự xuống hàng 2.
        Từ lg cụm này là flex bình thường: Lang/Theme + actions cùng 1 hàng.
      */}
      <div className="contents lg:flex lg:w-auto lg:shrink-0 lg:items-center lg:gap-2">
        <LangToggle />
        <ThemeToggle />
        {actions ? (
          <div className="order-last flex w-full min-w-0 items-center justify-end gap-1.5 sm:gap-2 lg:order-none lg:w-auto">
            {actions}
          </div>
        ) : null}
      </div>
    </header>
  );
}
