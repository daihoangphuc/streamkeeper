import { Suspense, lazy, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Activity,
  ChevronDown,
  Crown,
  Film,
  Home,
  Languages,
  LogOut,
  Moon,
  Radio,
  Settings,
  Sun,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { purgeGlobalQueryCache } from "@/lib/queries";
import { Button } from "@/components/ui/button";
import { themeStore, toggleThemeWithTransition } from "@/lib/theme";
import { setLang, useLang, useT } from "@/lib/i18n";
import { useAuth0 } from "@/lib/auth0";
import { setApiKeyCredential } from "@/lib/auth-token";
import { logoutBff, useBffSession } from "@/lib/bff-auth";
import { useCurrentUser } from "@/lib/use-current-user";
import { cn } from "@/lib/utils";

const LazyConfirmDialog = lazy(() =>
  import("@/components/confirm-dialog").then((m) => ({ default: m.ConfirmDialog })),
);

function formatMenuPlan(tier: string): string {
  if (tier === "studio") return "Studio";
  if (tier === "pro") return "Pro";
  if (tier === "unlimited") return "Unlimited";
  return "Free";
}

function useLogoutAction() {
  const tr = useT();
  const navigate = useNavigate();
  const bff = useBffSession();
  const auth0 = useAuth0();
  const auth0Configured = auth0.isConfigured;
  const auth0Authenticated = auth0.isAuthenticated;
  const auth0Logout = auth0Configured
    ? () =>
        auth0.logout({
          logoutParams: { returnTo: window.location.origin + "/login" },
        })
    : null;

  return () => {
    // Xóa cả API key trong localStorage (chế độ 1 user) lẫn cookie/token.
    setApiKeyCredential(null);
    purgeGlobalQueryCache();
    if (bff.enabled) {
      void logoutBff().then(({ logoutUrl }) => {
        toast.success(tr("shell.logoutSuccess"), {
          description: tr("shell.logoutSuccessDesc"),
        });
        if (logoutUrl) {
          window.location.assign(logoutUrl);
        } else {
          void navigate({ to: "/login" });
        }
      });
      return;
    }
    toast.success(tr("shell.logoutSuccess"), {
      description: tr("shell.logoutSuccessDesc"),
    });
    if (auth0Authenticated && auth0Logout) {
      auth0Logout();
    } else {
      void navigate({ to: "/login" });
    }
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

/** Nút đổi ngôn ngữ VI/EN cho console (persist localStorage). */
export function LangToggle({ className }: { className?: string }) {
  const tr = useT();
  const vi = useLang() === "vi";
  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      onClick={() => setLang(vi ? "en" : "vi")}
      aria-label={tr("shell.langSwitch")}
      title={tr("shell.langTitle")}
      className={cn("touch-44 h-9 w-9 shrink-0 text-muted-foreground", className)}
    >
      <Languages className="h-4 w-4" aria-hidden="true" />
    </Button>
  );
}

/** Nút đổi sáng/tối — dùng ở topbar (đứng đầu hàng action) lẫn trang login. */
export function ThemeToggle({ className }: { className?: string }) {
  const tr = useT();
  const theme = useSyncExternalStore(
    themeStore.subscribe,
    themeStore.getSnapshot,
    themeStore.getServerSnapshot,
  );
  const dark = theme === "dark";

  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      onClick={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        toggleThemeWithTransition({
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        });
      }}
      aria-label={dark ? tr("shell.themeToLight") : tr("shell.themeToDark")}
      title={dark ? tr("shell.themeLight") : tr("shell.themeDark")}
      className={cn("touch-44 h-9 w-9 shrink-0 text-muted-foreground", className)}
    >
      <span className="relative grid h-4 w-4 place-items-center" aria-hidden="true">
        <span
          className={cn(
            "inline-flex transition-[transform,opacity] duration-250 ease-smooth",
            dark ? "rotate-0 scale-100 opacity-100" : "-rotate-90 scale-0 opacity-0",
          )}
        >
          <Sun className="h-4 w-4" aria-hidden="true" />
        </span>
        <span
          className={cn(
            "absolute inline-flex transition-[transform,opacity] duration-250 ease-smooth",
            dark ? "rotate-90 scale-0 opacity-0" : "rotate-0 scale-100 opacity-100",
          )}
        >
          <Moon className="h-4 w-4" aria-hidden="true" />
        </span>
      </span>
    </Button>
  );
}

/** Avatar + dropdown menu hiển thị thông tin tài khoản, gói hiện tại và nút đăng xuất ở góc phải header. */
export function UserAccountMenu({ className }: { className?: string }) {
  const vi = useLang() === "vi";
  const tr = useT();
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
  } = useCurrentUser();
  const runLogout = useLogoutAction();

  const [open, setOpen] = useState(false);
  const [confirmingLogout, setConfirmingLogout] = useState(false);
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

  const displayName = name || (email ? email.split("@")[0] : vi ? "Tài khoản" : "Account");
  const planLabel = isAdmin
    ? "Admin · Unlimited"
    : isPlanExpired || planTier === "expired"
      ? vi
        ? "Gói đã hết hạn"
        : "Plan expired"
      : isTrial
        ? vi
          ? trialDaysRemaining
            ? `Dùng thử · còn ${trialDaysRemaining} ngày`
            : "Dùng thử 7 ngày"
          : trialDaysRemaining
            ? `Trial · ${trialDaysRemaining}d left`
            : "7-day Trial"
        : `${vi ? "Gói" : "Plan"} ${formatMenuPlan(planTier)}`;
  const menuItems = isAdmin
    ? [
        {
          to: "/dashboard",
          icon: Activity,
          label: vi ? "Bảng điều khiển" : "Console",
          badge: null,
        },
        {
          to: "/users",
          icon: Users,
          label: vi ? "Quản lý người dùng" : "Manage users",
          badge: null,
        },
        {
          to: "/settings",
          icon: Settings,
          label: vi ? "Cài đặt hệ thống" : "System settings",
          badge: null,
        },
        { to: "/", icon: Home, label: vi ? "Trang chủ" : "Home", badge: null },
      ]
    : [
        {
          to: "/targets",
          icon: Radio,
          label: vi ? "Kênh theo dõi" : "Monitored channels",
          badge: null,
        },
        {
          to: "/recordings",
          icon: Film,
          label: vi ? "Bản ghi của tôi" : "My recordings",
          badge: null,
        },
        {
          to: "/pricing",
          icon: Crown,
          label: vi ? "Bảng giá & Nâng cấp" : "Pricing & Upgrade",
          badge:
            planTier === "free" || planTier === "expired" || isPlanExpired
              ? vi
                ? "Nâng cấp"
                : "Upgrade"
              : null,
        },
      ];

  return (
    <div ref={containerRef} className={cn("relative", className)}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={
          email ? `${vi ? "Tài khoản" : "Account"}: ${email}` : vi ? "Tài khoản" : "Account"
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
        className="touch-44 inline-flex h-9 w-9 shrink-0 items-center justify-center gap-2 rounded-full border border-border bg-surface px-0 text-sm transition-colors hover:border-primary/40 hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-auto sm:justify-start sm:pl-1 sm:pr-2.5"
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
          aria-label={vi ? "Menu tài khoản" : "Account menu"}
          className="sk-fade-in absolute right-0 top-[calc(100%+0.5rem)] z-50 w-72 max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg"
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
                    className="truncate font-mono text-[11px] text-muted-foreground"
                    title={email}
                  >
                    {email}
                  </div>
                ) : null}
              </div>
            </div>

            <div className="mt-2.5 flex items-center justify-between gap-2 rounded-md border border-border/70 bg-surface-2/60 px-2.5 py-1.5 text-xs">
              <span className="font-medium text-foreground">{planLabel}</span>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {targetsUsed} / {isUnlimited ? "∞" : maxTargets} {vi ? "kênh" : "channels"}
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

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              setConfirmingLogout(true);
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
