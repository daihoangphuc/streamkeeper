import { Link, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Activity, Radio, Film, Compass, Webhook, Settings, Signal, Menu } from "lucide-react";
import { cn } from "@/lib/utils";
import { HealthSidebarCard } from "@/components/health-status";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";

const nav = [
  { to: "/", label: "Overview", icon: Activity },
  { to: "/targets", label: "Targets", icon: Radio },
  { to: "/recordings", label: "Recordings", icon: Film },
  { to: "/discovery", label: "Discovery", icon: Compass },
  { to: "/webhooks", label: "Webhooks", icon: Webhook },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

export function AppSidebar() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  return (
    <aside className="hidden w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar lg:flex">
      <div className="flex h-16 items-center gap-2.5 border-b border-sidebar-border px-5">
        <div className="relative grid h-8 w-8 place-items-center rounded-md bg-live text-live-foreground">
          <Signal className="h-4 w-4" />
          <span className="pulse-live absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-live" />
        </div>
        <div className="leading-tight">
          <div className="text-sm font-bold tracking-tight text-sidebar-foreground">
            StreamKeeper
          </div>
          <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
            broadcast console
          </div>
        </div>
      </div>

      <nav className="flex-1 space-y-0.5 p-3">
        {nav.map(({ to, label, icon: Icon }) => {
          const active = to === "/" ? pathname === "/" : pathname.startsWith(to);
          return (
            <Link
              key={to}
              to={to}
              className={cn(
                "flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors",
                active
                  ? "bg-sidebar-accent text-sidebar-accent-foreground"
                  : "text-sidebar-foreground/70 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
              )}
            >
              <Icon className={cn("h-4 w-4", active ? "text-primary" : "")} />
              <span className="flex-1">{label}</span>
              {active && <span className="h-1.5 w-1.5 rounded-full bg-primary" />}
            </Link>
          );
        })}
      </nav>

      <div className="border-t border-sidebar-border p-4">
        {/* Real data from GET /healthz, /readyz, /metrics (doc §5).
            The previous hardcoded "124.6 GB of 200 GB" figures had no documented
            source and were removed rather than guessed. */}
        <HealthSidebarCard />
      </div>
    </aside>
  );
}

/**
 * Below `lg` the sidebar is hidden, so navigation lives in this drawer.
 * Without it the console had no way to change page on phones/tablets.
 */
function MobileNav() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [open, setOpen] = useState(false);

  // Close the drawer whenever navigation happens.
  useEffect(() => setOpen(false), [pathname]);

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger
        aria-label="Mở menu điều hướng"
        className="grid h-9 w-9 shrink-0 place-items-center rounded-md border border-border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground lg:hidden"
      >
        <Menu className="h-4 w-4" />
      </SheetTrigger>
      <SheetContent side="left" className="w-64 border-sidebar-border bg-sidebar p-0">
        <SheetTitle className="sr-only">Điều hướng StreamKeeper</SheetTitle>
        <div className="flex h-16 items-center gap-2.5 border-b border-sidebar-border px-5">
          <div className="relative grid h-8 w-8 place-items-center rounded-md bg-live text-live-foreground">
            <Signal className="h-4 w-4" />
          </div>
          <div className="leading-tight">
            <div className="text-sm font-bold tracking-tight text-sidebar-foreground">
              StreamKeeper
            </div>
            <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
              broadcast console
            </div>
          </div>
        </div>
        <nav className="space-y-0.5 p-3">
          {nav.map(({ to, label, icon: Icon }) => {
            const active = to === "/" ? pathname === "/" : pathname.startsWith(to);
            return (
              <Link
                key={to}
                to={to}
                className={cn(
                  "flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors",
                  active
                    ? "bg-sidebar-accent text-sidebar-accent-foreground"
                    : "text-sidebar-foreground/70 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
                )}
              >
                <Icon className={cn("h-4 w-4", active ? "text-primary" : "")} />
                <span className="flex-1">{label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="border-t border-sidebar-border p-4">
          <HealthSidebarCard />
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
    <header className="sticky top-0 z-10 flex h-16 items-center gap-3 border-b border-border bg-background/80 px-4 backdrop-blur sm:px-6">
      <MobileNav />
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-lg font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="truncate text-xs text-muted-foreground">{subtitle}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2">{actions}</div>
    </header>
  );
}
