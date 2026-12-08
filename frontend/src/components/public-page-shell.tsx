import { Link, useRouterState } from "@tanstack/react-router";
import { Suspense, lazy, useContext, type ReactNode } from "react";

import { LangToggle, ThemeToggle } from "@/components/shell-controls";
import { Button } from "@/components/ui/button";
import { stripTrailingSlashes } from "@/lib/api-client";
import { useBffSelector } from "@/lib/bff-auth";
import { useLang } from "@/lib/i18n";
import { readUiBootHint } from "@/lib/ui-boot-hint";
import { useBillingVisibility } from "@/lib/use-billing-visibility";
import { useCurrentUser } from "@/lib/use-current-user";
import { usePublicAuthState } from "@/lib/use-public-auth";
import { UserShellContext } from "@/lib/user-shell-context";
import { cn } from "@/lib/utils";

const UserAccountMenu = lazy(() =>
  import("@/components/user-menu").then((m) => ({ default: m.UserAccountMenu })),
);

function formatPlanLabel(
  tier: string,
  options: {
    isPlanExpired: boolean;
    isTrial: boolean;
    trialDaysRemaining: number | null;
    vi: boolean;
  },
): string {
  if (tier === "studio") return "Studio";
  if (tier === "pro") return "Pro";
  if (tier === "unlimited") return "Unlimited";
  if (tier === "expired" || options.isPlanExpired) {
    return options.vi ? "Hết hạn" : "Expired";
  }
  if (options.isTrial && options.trialDaysRemaining !== null && options.trialDaysRemaining > 0) {
    return options.vi
      ? `Dùng thử · ${options.trialDaysRemaining} ngày`
      : `Trial · ${options.trialDaysRemaining}d`;
  }
  return options.vi ? "Dùng thử 7 ngày" : "7-day Trial";
}

interface PublicPageShellProps {
  children: ReactNode;
  maxWidthClass?: string;
  workspace?: boolean;
}

function PublicPageShellInner({
  children,
  maxWidthClass = "max-w-7xl",
  workspace = false,
}: PublicPageShellProps) {
  const lang = useLang();
  const vi = lang === "vi";
  const rawPathname = useRouterState({ select: (s) => s.location.pathname });
  const pathname = stripTrailingSlashes(rawPathname) || "/";
  const isAuthenticated = usePublicAuthState();
  const bootHint = readUiBootHint();
  const bffPendingWithHint = useBffSelector((s) => Boolean(bootHint?.authenticated) && !s.checked);
  const effectiveAuthed = isAuthenticated || bffPendingWithHint;
  const {
    isAdmin,
    isLoading: userLoading,
    planTier,
    configuredPlanTier,
    isPlanExpired,
    isTrial,
    canRecord,
    trialDaysRemaining,
    canExportMp4,
  } = useCurrentUser({
    enabled: effectiveAuthed,
  });
  const { billingVisible } = useBillingVisibility();

  const roleReady = !userLoading || Boolean(bootHint?.authenticated);
  const showUserWorkspaceNav = effectiveAuthed && roleReady && !isAdmin;
  const showExpiredBanner =
    showUserWorkspaceNav && !userLoading && (isPlanExpired || !canRecord || planTier === "expired");
  const showTrialBanner =
    showUserWorkspaceNav &&
    !userLoading &&
    !showExpiredBanner &&
    isTrial &&
    trialDaysRemaining !== null &&
    trialDaysRemaining > 0;

  const navLinks: ReadonlyArray<{ to: string; label: string; matchPrefix: boolean }> =
    showUserWorkspaceNav
      ? [
          { to: "/", label: vi ? "Trang chủ" : "Home", matchPrefix: false },
          { to: "/discovery", label: vi ? "Khám phá" : "Discovery", matchPrefix: true },
          { to: "/targets", label: vi ? "Kênh theo dõi" : "Channels", matchPrefix: true },
          { to: "/recordings", label: vi ? "Bản ghi" : "Recordings", matchPrefix: true },
          ...(billingVisible
            ? [{ to: "/pricing", label: vi ? "Bảng giá" : "Pricing", matchPrefix: false }]
            : []),
        ]
      : [
          { to: "/", label: vi ? "Trang chủ" : "Home", matchPrefix: false },
          ...(billingVisible
            ? [{ to: "/pricing", label: vi ? "Bảng giá" : "Pricing", matchPrefix: false }]
            : []),
          { to: "/privacy", label: vi ? "Bảo mật" : "Privacy", matchPrefix: false },
          { to: "/terms", label: vi ? "Điều khoản" : "Terms", matchPrefix: false },
        ];

  const isActiveLink = (item: { to: string; matchPrefix: boolean }) =>
    item.matchPrefix
      ? pathname === item.to || pathname.startsWith(`${item.to}/`)
      : pathname === item.to;

  return (
    <UserShellContext.Provider value={true}>
      <div className="min-app-frame relative flex w-full flex-col overflow-x-clip bg-background text-foreground">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        >
          {vi ? "Bỏ qua tới nội dung chính" : "Skip to main content"}
        </a>
        <header className="sticky top-0 z-30 border-b border-border bg-background/95 md:bg-background/85 md:backdrop-blur">
          <div
            className={cn(
              "mx-auto flex h-16 w-full items-center justify-between gap-3 px-4 sm:px-6 lg:h-20",
              maxWidthClass,
            )}
          >
            <div className="flex min-w-0 items-center gap-4 xl:gap-7">
              <Link
                to="/"
                aria-label="StreamKeeper"
                className="inline-flex shrink-0 items-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <img
                  src="/logo.svg"
                  alt=""
                  width={160}
                  height={40}
                  decoding="async"
                  className="h-8 w-32 sm:h-10 sm:w-40"
                />
              </Link>

              <nav
                aria-label={vi ? "Chính" : "Primary"}
                className="hidden items-center gap-1 lg:flex"
              >
                {navLinks.map((item) => {
                  const active = isActiveLink(item);
                  return (
                    <Link
                      key={item.to}
                      to={item.to}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "relative whitespace-nowrap rounded-md px-2.5 py-2 text-sm font-medium transition-colors",
                        active
                          ? "bg-muted text-foreground before:absolute before:inset-x-2.5 before:-bottom-[1px] before:h-0.5 before:bg-primary"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                      )}
                    >
                      {item.label}
                    </Link>
                  );
                })}
              </nav>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              {showUserWorkspaceNav ? (
                billingVisible ? (
                  <Link
                    to="/pricing"
                    title={vi ? "Xem gói dịch vụ" : "View plan & quota"}
                    className={cn(
                      "hidden items-center rounded-md border px-2.5 py-1.5 text-xs font-semibold transition-colors md:inline-flex",
                      isPlanExpired || planTier === "expired"
                        ? "border-destructive/40 bg-destructive/10 text-destructive hover:border-destructive/60"
                        : isTrial
                          ? "border-warn/40 bg-warn/10 text-warn hover:border-warn/60"
                          : "border-border bg-surface-2 text-foreground hover:border-primary/40",
                    )}
                  >
                    {formatPlanLabel(planTier, {
                      isPlanExpired,
                      isTrial,
                      trialDaysRemaining,
                      vi,
                    })}
                  </Link>
                ) : (
                  <span
                    className={cn(
                      "hidden items-center rounded-md border px-2.5 py-1.5 text-xs font-semibold md:inline-flex",
                      isPlanExpired || planTier === "expired"
                        ? "border-destructive/40 bg-destructive/10 text-destructive"
                        : isTrial
                          ? "border-warn/40 bg-warn/10 text-warn"
                          : "border-border bg-surface-2 text-foreground",
                    )}
                  >
                    {formatPlanLabel(planTier, {
                      isPlanExpired,
                      isTrial,
                      trialDaysRemaining,
                      vi,
                    })}
                  </span>
                )
              ) : null}
              <LangToggle />
              <ThemeToggle />
              {!effectiveAuthed ? (
                <>
                  <Button asChild variant="outline" size="sm" className="ml-1 px-2.5 sm:px-3">
                    <Link to="/login">{vi ? "Đăng nhập" : "Sign in"}</Link>
                  </Button>
                  <Button asChild size="sm" className="px-2.5 sm:px-3">
                    <Link to="/login" search={{ mode: "register" } as never}>
                      {vi ? "Đăng ký" : "Sign up"}
                    </Link>
                  </Button>
                </>
              ) : !roleReady ? null : isAdmin ? (
                <>
                  <Button
                    asChild
                    variant="outline"
                    size="sm"
                    className="ml-1 hidden sm:inline-flex"
                  >
                    <Link to="/dashboard">{vi ? "Bảng điều khiển" : "Console"}</Link>
                  </Button>
                  <Suspense fallback={null}>
                    <UserAccountMenu />
                  </Suspense>
                </>
              ) : (
                <Suspense fallback={null}>
                  <UserAccountMenu />
                </Suspense>
              )}
            </div>
          </div>

          {/* Mobile & tablet sub-navigation bar */}
          <div className="border-t border-border bg-surface/60 lg:hidden">
            <nav
              aria-label={vi ? "Di động" : "Mobile"}
              className="scroll-x mx-auto flex items-center gap-1 px-4 py-1.5 sm:px-6"
            >
              {navLinks.map((item) => {
                const active = isActiveLink(item);
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "inline-flex min-h-9 shrink-0 items-center rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                      active
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    {item.label}
                  </Link>
                );
              })}
            </nav>
          </div>
        </header>

        {showExpiredBanner ? (
          <div
            role="alert"
            className="border-b border-destructive/35 bg-destructive/10 text-destructive"
          >
            <div
              className={cn(
                "mx-auto flex w-full flex-col justify-between gap-2 px-4 py-2.5 text-xs sm:flex-row sm:items-center sm:px-6",
                maxWidthClass,
              )}
            >
              <span>
                {!billingVisible
                  ? vi
                    ? "Thời gian trải nghiệm miễn phí 7 ngày của bạn đã hết hạn — các kênh theo dõi tự động đã tạm dừng để tối ưu tài nguyên. Bạn vẫn xem lại được toàn bộ bản ghi cũ; liên hệ quản trị viên nếu cần gia hạn."
                    : "Your 7-day free trial has ended — automated channel recording is paused to conserve capacity. Existing recordings remain viewable online; contact the administrator if you need an extension."
                  : configuredPlanTier === "free"
                    ? vi
                      ? "Gói dùng thử 7 ngày của bạn đã hết hạn — các kênh theo dõi tự động đã tạm dừng. Bạn vẫn xem lại được bản ghi cũ; nâng cấp Pro hoặc Studio để tiếp tục ghi hình."
                      : "Your 7-day free trial has expired — automated channel recording is paused. Existing recordings remain viewable; upgrade to Pro or Studio to resume recording."
                    : vi
                      ? "Gói đăng ký của bạn đã hết hạn — các kênh theo dõi tự động đã tạm dừng. Gia hạn Pro hoặc Studio để tiếp tục ghi hình."
                      : "Your subscription has expired — automated channel recording is paused. Renew Pro or Studio to resume recording."}
              </span>
              {billingVisible ? (
                <Button asChild size="sm" className="h-7 shrink-0 px-3 text-xs">
                  <Link to="/pricing">{vi ? "Nâng cấp ngay" : "Upgrade now"}</Link>
                </Button>
              ) : null}
            </div>
          </div>
        ) : showTrialBanner ? (
          <div role="status" className="border-b border-warn/30 bg-warn/10 text-foreground">
            <div
              className={cn(
                "mx-auto flex w-full flex-col justify-between gap-2 px-4 py-2 text-xs sm:flex-row sm:items-center sm:px-6",
                maxWidthClass,
              )}
            >
              <span>
                {billingVisible
                  ? vi
                    ? `Bạn đang dùng thử miễn phí 7 ngày (còn ${trialDaysRemaining} ngày). Nâng cấp Pro hoặc Studio để tiếp tục ghi hình không gián đoạn và tải file MP4.`
                    : `You are on a 7-day free trial (${trialDaysRemaining} ${trialDaysRemaining === 1 ? "day" : "days"} left). Upgrade to Pro or Studio for uninterrupted recording and MP4 downloads.`
                  : vi
                    ? canExportMp4
                      ? `Bạn đang trong thời gian trải nghiệm miễn phí 7 ngày (còn ${trialDaysRemaining} ngày) — theo dõi tối đa 2 kênh và xuất tải file MP4.`
                      : `Bạn đang trong thời gian trải nghiệm miễn phí 7 ngày (còn ${trialDaysRemaining} ngày) — theo dõi tối đa 2 kênh và xem lại trực tuyến.`
                    : canExportMp4
                      ? `You are in your 7-day free trial (${trialDaysRemaining} ${trialDaysRemaining === 1 ? "day" : "days"} left) — monitor up to 2 channels with MP4 export included.`
                      : `You are in your 7-day free trial (${trialDaysRemaining} ${trialDaysRemaining === 1 ? "day" : "days"} left) — monitor up to 2 channels with online playback.`}
              </span>
              {billingVisible ? (
                <Link
                  to="/pricing"
                  className="shrink-0 font-semibold text-primary underline underline-offset-2 hover:opacity-80"
                >
                  {vi ? "Xem bảng giá →" : "View pricing →"}
                </Link>
              ) : null}
            </div>
          </div>
        ) : null}

        <main
          id="main-content"
          tabIndex={-1}
          className="flex-1 focus:outline-none"
          data-user-shell={workspace ? "true" : undefined}
        >
          <div
            className={cn(
              "mx-auto w-full px-4 sm:px-6",
              workspace ? "py-6 sm:py-8" : "py-8 sm:py-12",
              maxWidthClass,
            )}
          >
            {children}
          </div>
        </main>

        <footer className="cv-footer border-t border-border bg-surface/40">
          <div
            className={cn(
              "mx-auto flex w-full flex-col items-start justify-between gap-4 px-4 py-6 text-xs text-muted-foreground sm:flex-row sm:items-center sm:px-6",
              maxWidthClass,
            )}
          >
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
              <img
                src="/logo.svg"
                alt="StreamKeeper"
                width={128}
                height={32}
                loading="lazy"
                decoding="async"
                className="h-7 w-28"
              />
              <span>
                {vi
                  ? "Hệ thống ghi hình và lưu trữ livestream tự động"
                  : "Automated livestream archiving platform"}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <Link
                to="/"
                className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
              >
                {vi ? "Trang chủ" : "Home"}
              </Link>
              {showUserWorkspaceNav ? (
                <>
                  <Link
                    to="/discovery"
                    className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
                  >
                    {vi ? "Khám phá" : "Discovery"}
                  </Link>
                  <Link
                    to="/targets"
                    className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
                  >
                    {vi ? "Kênh theo dõi" : "Channels"}
                  </Link>
                  <Link
                    to="/recordings"
                    className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
                  >
                    {vi ? "Bản ghi" : "Recordings"}
                  </Link>
                </>
              ) : null}
              {billingVisible ? (
                <Link
                  to="/pricing"
                  className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
                >
                  {vi ? "Bảng giá" : "Pricing"}
                </Link>
              ) : null}
              <Link
                to="/privacy"
                className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
              >
                {vi ? "Chính sách bảo mật" : "Privacy Policy"}
              </Link>
              <Link
                to="/terms"
                className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
              >
                {vi ? "Điều khoản dịch vụ" : "Terms of Service"}
              </Link>
            </div>
          </div>
        </footer>
      </div>
    </UserShellContext.Provider>
  );
}

/**
 * Horizontal navigation shell shared by public marketing pages and authenticated
 * regular-user workspace pages. Collapses cleanly when already nested inside an
 * outer PublicPageShell (for example, __root.tsx keeping the shell mounted
 * during lazy route transitions).
 */
export function PublicPageShell({
  children,
  maxWidthClass = "max-w-7xl",
  workspace = false,
}: PublicPageShellProps) {
  const inParentShell = useContext(UserShellContext);
  if (inParentShell) {
    return <>{children}</>;
  }
  return (
    <PublicPageShellInner maxWidthClass={maxWidthClass} workspace={workspace}>
      {children}
    </PublicPageShellInner>
  );
}
