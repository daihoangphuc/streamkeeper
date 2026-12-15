import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Activity,
  ChevronDown,
  Crown,
  Download,
  Film,
  Home,
  LogOut,
  Radio,
  RefreshCw,
  Settings,
  ShieldCheck,
  Users,
} from "lucide-react";
import { purgeGlobalQueryCache } from "@/lib/query-client";
import { Button } from "@/components/ui/button";
import { type I18nKey, useLang, useT } from "@/lib/i18n";
import { getLocalizedLandingPath } from "@/lib/seo-locales";
import { setApiKeyCredential } from "@/lib/auth-token";
import { logoutBff, markBffLoggingOut, useBffSession } from "@/lib/bff-auth";
import { usePwaInstall } from "@/lib/pwa-install";
import { useBillingVisibility } from "@/lib/use-billing-visibility";
import { useCurrentUser } from "@/lib/use-current-user";
import { cn } from "@/lib/utils";

export { LangToggle, ThemeToggle } from "@/components/shell-controls";

const LazyConfirmDialog = lazy(() =>
  import("@/components/confirm-dialog").then((m) => ({ default: m.ConfirmDialog })),
);
const LazyPrivacyDataDialog = lazy(() =>
  import("@/components/privacy-data-dialog").then((m) => ({ default: m.PrivacyDataDialog })),
);
const LazyFreeRenewalDialog = lazy(() =>
  import("@/components/free-renewal-dialog").then((m) => ({ default: m.FreeRenewalDialog })),
);

function formatMenuPlan(tier: string, tr: (key: I18nKey) => string): string {
  if (tier === "studio") return "Studio";
  if (tier === "pro") return "Pro";
  if (tier === "unlimited") return tr("plan.unlimited");
  return tr("plan.free");
}

function useLogoutAction() {
  const tr = useT();
  const navigate = useNavigate();
  const bff = useBffSession();

  return () => {
    markBffLoggingOut(true);
    setApiKeyCredential(null);
    if (bff.enabled) {
      void logoutBff().finally(() => {
        void navigate({ to: "/login", replace: true }).finally(() => {
          purgeGlobalQueryCache();
        });
        void import("sonner").then(({ toast }) => {
          toast.success(tr("shell.logoutSuccess"), {
            description: tr("shell.logoutSuccessDesc"),
          });
        });
      });
      return;
    }
    void navigate({ to: "/login", replace: true }).finally(() => {
      purgeGlobalQueryCache();
    });
    void import("sonner").then(({ toast }) => {
      toast.success(tr("shell.logoutSuccess"), {
        description: tr("shell.logoutSuccessDesc"),
      });
    });
  };
}

function LogoutConfirmDialog({
  open,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onConfirm: () => void;
}) {
  const tr = useT();
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <LazyConfirmDialog
        open={open}
        onOpenChange={onOpenChange}
        title={tr("shell.logoutTitle")}
        description={tr("shell.logoutDesc")}
        confirmLabel={tr("shell.logoutConfirm")}
        cancelLabel={tr("shell.logoutStay")}
        destructive
        onConfirm={onConfirm}
      />
    </Suspense>
  );
}

function AccountAvatar({
  name,
  email,
  picture,
  imgBroken,
  onImageError,
  size = "sm",
}: {
  name: string | null;
  email: string;
  picture: string | null;
  imgBroken: boolean;
  onImageError: () => void;
  size?: "sm" | "md";
}) {
  const px = size === "md" ? 36 : 28;
  const boxClass = size === "md" ? "h-9 w-9 text-xs" : "h-7 w-7 text-[11px]";
  const initialsSource = (name || email || "U").trim();
  const initials = initialsSource.slice(0, 2).toUpperCase();

  if (picture && !imgBroken) {
    return (
      <img
        src={picture}
        alt=""
        width={px}
        height={px}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={onImageError}
        className={cn("shrink-0 rounded-full border border-border object-cover", boxClass)}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full border border-primary/25 bg-primary/15 font-semibold text-primary",
        boxClass,
      )}
    >
      {initials}
    </span>
  );
}

/** Avatar + dropdown menu hiển thị thông tin tài khoản, gói hiện tại và nút đăng xuất ở góc phải header. */
export function UserAccountMenu({ className }: { className?: string }) {
  const tr = useT();
  const lang = useLang();
  const homePath = getLocalizedLandingPath(lang);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const {
    email,
    name,
    picture,
    isAdmin,
    planTier,
    isPlanExpired,
    isTrial,
    isUnlimited,
    trialDaysRemaining,
    maxTargets,
    targetsUsed,
    freeCheckinEnabled,
    canRenewFree,
    freeCheckinDays,
  } = useCurrentUser();
  const { billingVisible } = useBillingVisibility();
  const { canInstall, installing, install: installPwa } = usePwaInstall();
  const runLogout = useLogoutAction();

  const [open, setOpen] = useState(false);
  const [confirmingLogout, setConfirmingLogout] = useState(false);
  const [privacyDialogOpen, setPrivacyDialogOpen] = useState(false);
  const [renewDialogOpen, setRenewDialogOpen] = useState(false);
  const [imgBroken, setImgBroken] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setImgBroken(false);
  }, [picture]);

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      const items = menuRef.current
        ? Array.from(menuRef.current.querySelectorAll<HTMLElement>('[role="menuitem"]'))
        : [];
      if (items.length === 0) return;
      const currentIdx = items.indexOf(document.activeElement as HTMLElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[(currentIdx + 1 + items.length) % items.length]?.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        items[(currentIdx - 1 + items.length) % items.length]?.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0]?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        items[items.length - 1]?.focus();
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const displayName = name || (email ? email.split("@")[0] : tr("userMenu.account"));
  const planLabel = isAdmin
    ? `Admin · ${tr("plan.unlimited")}`
    : isPlanExpired || planTier === "expired"
      ? tr("userMenu.planExpired")
      : isTrial
        ? trialDaysRemaining
          ? freeCheckinEnabled
            ? tr("checkin.menuDaysLeft", { days: trialDaysRemaining })
            : tr("userMenu.trialDaysLeft", { days: trialDaysRemaining })
          : freeCheckinEnabled
            ? tr("checkin.planBadgeFree")
            : tr("shell.planTrial7d")
        : tr("shell.planLabel", { plan: formatMenuPlan(planTier, tr) });
  const menuItems = isAdmin
    ? [
        {
          to: "/dashboard",
          icon: Activity,
          label: tr("nav.console"),
          badge: null,
        },
        {
          to: "/users",
          icon: Users,
          label: tr("userMenu.manageUsers"),
          badge: null,
        },
        {
          to: "/settings",
          icon: Settings,
          label: tr("userMenu.systemSettings"),
          badge: null,
        },
        { to: homePath, icon: Home, label: tr("nav.home"), badge: null },
      ]
    : [
        {
          to: "/targets",
          icon: Radio,
          label: tr("userMenu.monitoredChannels"),
          badge: null,
        },
        {
          to: "/recordings",
          icon: Film,
          label: tr("userMenu.myRecordings"),
          badge: null,
        },
        ...(billingVisible
          ? [
              {
                to: "/pricing",
                icon: Crown,
                label:
                  (planTier === "pro" || planTier === "studio") && !isPlanExpired
                    ? tr("userMenu.planAndBilling")
                    : tr("userMenu.pricingAndUpgrade"),
                badge:
                  planTier === "free" || planTier === "expired" || isPlanExpired
                    ? tr("userMenu.upgradeBadge")
                    : planTier === "studio"
                      ? "STUDIO"
                      : planTier === "pro"
                        ? "PRO"
                        : null,
              },
            ]
          : []),
      ];

  return (
    <div ref={containerRef} className={cn("relative", className)}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={
          email
            ? `${displayName} — ${tr("userMenu.account")} (${email})`
            : `${displayName} — ${tr("userMenu.account")}`
        }
        title={email || displayName}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
            window.requestAnimationFrame(() => {
              menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
            });
          }
        }}
        className="touch-44 inline-flex h-9 w-9 shrink-0 items-center justify-center gap-2 rounded-full border border-border-subtle bg-control-bg px-0 text-sm shadow-(--shadow-control) transition-colors hover:border-border-accent-coral hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-auto sm:justify-start sm:ps-1 sm:pe-2.5"
      >
        <AccountAvatar
          name={name}
          email={email}
          picture={picture}
          imgBroken={imgBroken}
          onImageError={() => setImgBroken(true)}
          size="sm"
        />
        <span className="hidden max-w-[120px] truncate text-xs font-medium text-foreground sm:inline">
          {displayName}
        </span>
        <ChevronDown
          className={cn(
            "hidden h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 sm:inline",
            open && "rotate-180",
          )}
          aria-hidden="true"
        />
      </button>

      {open ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label={tr("userMenu.menuLabel")}
          className="sk-fade-in absolute end-0 top-[calc(100%+0.5rem)] z-50 w-72 max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-2xl border border-border-hover bg-popover p-1.5 text-popover-foreground shadow-(--shadow-popover) backdrop-blur-xl"
        >
          <div className="px-3 py-2.5">
            <div className="flex items-center gap-2.5">
              <AccountAvatar
                name={name}
                email={email}
                picture={picture}
                imgBroken={imgBroken}
                onImageError={() => setImgBroken(true)}
                size="md"
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold text-foreground">{displayName}</div>
                {email ? (
                  <div
                    className="truncate text-start font-mono text-[11px] text-muted-foreground"
                    title={email}
                  >
                    <bdi dir="ltr">{email}</bdi>
                  </div>
                ) : null}
              </div>
            </div>

            <div className="mt-2.5 flex items-center justify-between gap-2 rounded-md border border-border/70 bg-surface-2/60 px-2.5 py-1.5 text-xs">
              <span className="font-medium text-foreground">{planLabel}</span>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                <bdi dir="ltr">
                  {targetsUsed} / {isUnlimited ? "∞" : maxTargets}
                </bdi>{" "}
                {tr("userMenu.channelsUnit")}
              </span>
            </div>
          </div>

          <div role="separator" className="my-1 h-px bg-border" />

          <div className="space-y-0.5">
            {menuItems.map((item) => {
              const Icon = item.icon;
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  role="menuitem"
                  onClick={() => setOpen(false)}
                  className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="flex-1 truncate">{item.label}</span>
                  {item.badge ? (
                    <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                      {item.badge}
                    </span>
                  ) : null}
                </Link>
              );
            })}
          </div>

          <div role="separator" className="my-1 h-px bg-border" />

          {!isAdmin && !billingVisible && freeCheckinEnabled ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                setRenewDialogOpen(true);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RefreshCw
                className={cn(
                  "h-3.5 w-3.5 shrink-0",
                  canRenewFree || isPlanExpired ? "text-primary" : "text-muted-foreground",
                )}
                aria-hidden="true"
              />
              <span className="flex-1 truncate">
                {tr("checkin.menuRenew", { days: freeCheckinDays })}
              </span>
              {canRenewFree || isPlanExpired ? (
                <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                  {tr("checkin.plusDaysShort", { days: freeCheckinDays })}
                </span>
              ) : null}
            </button>
          ) : null}

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              setPrivacyDialogOpen(true);
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ShieldCheck
              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <span>{tr("userMenu.privacyAndData")}</span>
          </button>

          {canInstall ? (
            <button
              type="button"
              role="menuitem"
              aria-disabled={installing || undefined}
              onClick={() => {
                if (installing) return;
                void installPwa();
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:opacity-60"
            >
              <Download className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span>{installing ? tr("userMenu.installingApp") : tr("userMenu.installApp")}</span>
            </button>
          ) : null}

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              setConfirmingLogout(true);
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <LogOut className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{tr("shell.logout")}</span>
          </button>
        </div>
      ) : null}

      <LogoutConfirmDialog
        open={confirmingLogout}
        onOpenChange={setConfirmingLogout}
        onConfirm={() => {
          setConfirmingLogout(false);
          runLogout();
        }}
      />

      {privacyDialogOpen ? (
        <Suspense fallback={null}>
          <LazyPrivacyDataDialog open={privacyDialogOpen} onOpenChange={setPrivacyDialogOpen} />
        </Suspense>
      ) : null}

      {renewDialogOpen ? (
        <Suspense fallback={null}>
          <LazyFreeRenewalDialog open={renewDialogOpen} onOpenChange={setRenewDialogOpen} />
        </Suspense>
      ) : null}
    </div>
  );
}

/**
 * Nút đăng xuất ở chân sidebar, có modal xác nhận để tránh bấm nhầm.
 */
export function SidebarLogout({ className }: { className?: string }) {
  const tr = useT();
  const [confirming, setConfirming] = useState(false);
  const runLogout = useLogoutAction();

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="icon"
        onClick={() => setConfirming(true)}
        aria-label={tr("shell.logout")}
        title={tr("shell.logout")}
        className={cn(
          "touch-44 h-9 w-9 shrink-0 border-sidebar-border bg-transparent text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive",
          className,
        )}
      >
        <LogOut className="h-4 w-4" aria-hidden="true" />
      </Button>

      <LogoutConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        onConfirm={() => {
          setConfirming(false);
          runLogout();
        }}
      />
    </>
  );
}
