import { Link, useRouterState } from "@tanstack/react-router";
import { Suspense, lazy, useContext, useState, type ReactNode } from "react";

import { BrandLogo } from "@/components/brand-logo";
import { LangToggle, ThemeToggle } from "@/components/shell-controls";
import { Button } from "@/components/ui/button";
import { openAdPreferences } from "@/lib/ad-consent";
import { useAdblockState } from "@/lib/adblock-state";
import { stripTrailingSlashes } from "@/lib/api-client";
import { useBffSelector } from "@/lib/bff-auth";
import { type I18nKey, type TranslationParams, useLang, useT } from "@/lib/i18n";
import { getLocalizedLandingPath, resolveSeoLandingPath } from "@/lib/seo-locales";
import { readUiBootHint } from "@/lib/ui-boot-hint";
import { useAdsConfig } from "@/lib/use-ads-config";
import { useBillingVisibility } from "@/lib/use-billing-visibility";
import { useCurrentUser } from "@/lib/use-current-user";
import { usePublicAuthState } from "@/lib/use-public-auth";
import { UserShellContext } from "@/lib/user-shell-context";
import { cn } from "@/lib/utils";

const UserAccountMenu = lazy(() =>
  import("@/components/user-menu").then((m) => ({ default: m.UserAccountMenu })),
);
const LazyFreeRenewalDialog = lazy(() =>
  import("@/components/free-renewal-dialog").then((m) => ({ default: m.FreeRenewalDialog })),
);
const LazyAdConsentBanner = lazy(() =>
  import("@/components/ads/ad-consent-banner").then((m) => ({ default: m.AdConsentBanner })),
);
const LazyAdblockNoticeDialog = lazy(() =>
  import("@/components/ads/adblock-notice-dialog").then((m) => ({
    default: m.AdblockNoticeDialog,
  })),
);

function formatPlanLabel(
  tier: string,
  options: {
    isPlanExpired: boolean;
    isTrial: boolean;
    freeCheckinEnabled: boolean;
    trialDaysRemaining: number | null;
    tr: (key: I18nKey, params?: TranslationParams) => string;
  },
): string {
  if (tier === "studio") return "Studio";
  if (tier === "pro") return "Pro";
  if (tier === "unlimited") return "Unlimited";
  if (tier === "expired" || options.isPlanExpired) {
    return options.tr("shell.planExpiredShort");
  }
  if (options.isTrial && options.trialDaysRemaining !== null && options.trialDaysRemaining > 0) {
    return options.freeCheckinEnabled
      ? options.tr("checkin.planBadgeDays", { days: options.trialDaysRemaining })
      : options.tr("shell.planTrialDays", { days: options.trialDaysRemaining });
  }
  return options.freeCheckinEnabled
    ? options.tr("checkin.planBadgeFree")
    : options.tr("shell.planTrial7d");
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
  const tr = useT();
  const lang = useLang();
  const homePath = getLocalizedLandingPath(lang);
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
    freeCheckinEnabled,
    canRenewFree,
    freeCheckinDays,
  } = useCurrentUser({
    enabled: effectiveAuthed,
  });
  const { billingVisible } = useBillingVisibility();
  const adsConfig = useAdsConfig();
  const adblock = useAdblockState();
  const [renewOpen, setRenewOpen] = useState(false);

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
          { to: "/", label: tr("nav.home"), matchPrefix: false },
          { to: "/discovery", label: tr("nav.discovery"), matchPrefix: true },
          { to: "/targets", label: tr("nav.channels"), matchPrefix: true },
          { to: "/recordings", label: tr("nav.recordings"), matchPrefix: true },
          ...(billingVisible
            ? [{ to: "/pricing", label: tr("nav.pricing"), matchPrefix: false }]
            : []),
        ]
      : [
          { to: "/", label: tr("nav.home"), matchPrefix: false },
          ...(billingVisible
            ? [{ to: "/pricing", label: tr("nav.pricing"), matchPrefix: false }]
            : []),
          { to: "/privacy", label: tr("nav.privacy"), matchPrefix: false },
          { to: "/terms", label: tr("nav.terms"), matchPrefix: false },
        ];

  const isActiveLink = (item: { to: string; matchPrefix: boolean }) =>
    item.to === "/"
      ? resolveSeoLandingPath(pathname) !== null
      : item.matchPrefix
        ? pathname === item.to || pathname.startsWith(`${item.to}/`)
        : pathname === item.to;

  return (
    <UserShellContext.Provider value={true}>
      <div className="min-app-frame relative flex w-full flex-col overflow-x-clip bg-background text-foreground">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:start-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary-fill focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-fill-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        >
          {tr("shell.skipToContent")}
        </a>
        <header className="sticky top-0 z-30 border-b border-border bg-header-bg-solid shadow-(--shadow-header) md:bg-header-bg md:backdrop-blur">
          <div
            className={cn(
              "mx-auto flex h-16 w-full items-center justify-between gap-3 px-4 sm:px-6 lg:h-20",
              maxWidthClass,
            )}
          >
            <div className="flex min-w-0 items-center gap-4 xl:gap-7">
              <Link
                to={homePath as "/"}
                aria-label="StreamKeeper"
                className="inline-flex shrink-0 items-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <BrandLogo
                  compactOnMobile
                  width={160}
                  height={40}
                  className="h-8 w-32 sm:h-10 sm:w-40"
                />
              </Link>

              <nav
                aria-label={tr("shell.primaryNav")}
                className="hidden items-center gap-1 lg:flex"
              >
                {navLinks.map((item) => {
                  const active = isActiveLink(item);
                  return (
                    <Link
                      key={item.to}
                      to={(item.to === "/" ? homePath : item.to) as "/"}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "relative whitespace-nowrap rounded-md px-2.5 py-2 text-sm font-medium transition-colors",
                        active
                          ? "bg-muted text-foreground before:absolute before:inset-x-2.5 before:-bottom-[1px] before:h-0.5 before:bg-primary-fill"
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
                    title={tr("shell.viewPlanQuota")}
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
                      freeCheckinEnabled,
                      trialDaysRemaining,
                      tr,
                    })}
                  </Link>
                ) : freeCheckinEnabled ? (
                  <button
                    type="button"
                    onClick={() => setRenewOpen(true)}
                    title={tr("checkin.planBadgeTooltip")}
                    className={cn(
                      "hidden items-center rounded-md border px-2.5 py-1.5 text-xs font-semibold transition-colors md:inline-flex",
                      isPlanExpired || planTier === "expired"
                        ? "border-destructive/40 bg-destructive/10 text-destructive hover:border-destructive/60"
                        : canRenewFree
                          ? "border-warn/40 bg-warn/10 text-warn hover:border-warn/60"
                          : "border-border bg-surface-2 text-foreground hover:border-primary/40",
                    )}
                  >
                    {formatPlanLabel(planTier, {
                      isPlanExpired,
                      isTrial,
                      freeCheckinEnabled,
                      trialDaysRemaining,
                      tr,
                    })}
                  </button>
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
                      freeCheckinEnabled,
                      trialDaysRemaining,
                      tr,
                    })}
                  </span>
                )
              ) : null}
              <LangToggle />
              <ThemeToggle />
              {!effectiveAuthed ? (
                <>
                  <Button asChild variant="outline" size="sm" className="ms-1 px-2.5 sm:px-3">
                    <Link to="/login">{tr("nav.signIn")}</Link>
                  </Button>
                  <Button asChild size="sm" className="px-2.5 sm:px-3">
                    <Link to="/login" search={{ mode: "register" } as never}>
                      {tr("nav.signUp")}
                    </Link>
                  </Button>
                </>
              ) : !roleReady ? null : isAdmin ? (
                <>
                  <Button
                    asChild
                    variant="outline"
                    size="sm"
                    className="ms-1 hidden sm:inline-flex"
                  >
                    <Link to="/dashboard">{tr("nav.console")}</Link>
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
          <div className="border-t border-border bg-footer-bg lg:hidden">
            <nav
              aria-label={tr("shell.mobileNav")}
              className="scroll-x mx-auto flex items-center gap-1 px-4 py-1.5 sm:px-6"
            >
              {navLinks.map((item) => {
                const active = isActiveLink(item);
                return (
                  <Link
                    key={item.to}
                    to={(item.to === "/" ? homePath : item.to) as "/"}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "inline-flex min-h-9 shrink-0 items-center rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                      active
                        ? "border border-primary-fill-border bg-primary-fill font-semibold text-primary-fill-foreground shadow-(--shadow-control)"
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
                  ? freeCheckinEnabled
                    ? tr("checkin.expiredBanner", { days: freeCheckinDays })
                    : tr("shell.expiredBannerNoBilling")
                  : configuredPlanTier === "free"
                    ? tr("shell.expiredBannerFree")
                    : tr("shell.expiredBannerPaid")}
              </span>
              {billingVisible ? (
                <Button asChild size="sm" className="h-7 shrink-0 px-3 text-xs">
                  <Link to="/pricing">{tr("shell.upgradeNow")}</Link>
                </Button>
              ) : freeCheckinEnabled ? (
                <Button
                  type="button"
                  size="sm"
                  className="h-7 shrink-0 px-3 text-xs"
                  onClick={() => setRenewOpen(true)}
                >
                  {tr("checkin.renewBtn", { days: freeCheckinDays })}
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
                  ? tr("shell.trialBannerBilling", { days: trialDaysRemaining })
                  : freeCheckinEnabled
                    ? canRenewFree
                      ? tr("checkin.expiringBanner", {
                          days: trialDaysRemaining,
                          renewDays: freeCheckinDays,
                        })
                      : canExportMp4
                        ? tr("checkin.activeBannerExport", { days: trialDaysRemaining })
                        : tr("checkin.activeBannerView", { days: trialDaysRemaining })
                    : canExportMp4
                      ? tr("shell.trialBannerNoBillingExport", { days: trialDaysRemaining })
                      : tr("shell.trialBannerNoBillingView", { days: trialDaysRemaining })}
              </span>
              {billingVisible ? (
                <Link
                  to="/pricing"
                  className="shrink-0 font-semibold text-primary underline underline-offset-2 hover:opacity-80"
                >
                  {tr("shell.viewPricingArrow")}
                </Link>
              ) : freeCheckinEnabled && canRenewFree ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 shrink-0 px-3 text-xs"
                  onClick={() => setRenewOpen(true)}
                >
                  {tr("checkin.renewBtn", { days: freeCheckinDays })}
                </Button>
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

        <footer className="cv-footer border-t border-border bg-footer-bg">
          <div
            className={cn(
              "mx-auto flex w-full flex-col items-start justify-between gap-4 px-4 py-6 text-xs text-muted-foreground sm:flex-row sm:items-center sm:px-6",
              maxWidthClass,
            )}
          >
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
              <BrandLogo
                alt="StreamKeeper"
                width={128}
                height={32}
                loading="lazy"
                className="h-7 w-28"
              />
              <span>{tr("shell.footerTagline")}</span>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <Link
                to={homePath as "/"}
                className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
              >
                {tr("nav.home")}
              </Link>
              {showUserWorkspaceNav ? (
                <>
                  <Link
                    to="/discovery"
                    className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
                  >
                    {tr("nav.discovery")}
                  </Link>
                  <Link
                    to="/targets"
                    className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
                  >
                    {tr("nav.channels")}
                  </Link>
                  <Link
                    to="/recordings"
                    className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
                  >
                    {tr("nav.recordings")}
                  </Link>
                </>
              ) : null}
              {billingVisible ? (
                <Link
                  to="/pricing"
                  className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
                >
                  {tr("nav.pricing")}
                </Link>
              ) : null}
              <Link
                to="/privacy"
                className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
              >
                {tr("nav.privacyPolicy")}
              </Link>
              <Link
                to="/terms"
                className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
              >
                {tr("nav.termsOfService")}
              </Link>
              {adsConfig?.enabled && adsConfig.hasCookieProviders && !isAdmin ? (
                <button
                  type="button"
                  onClick={openAdPreferences}
                  className="inline-flex min-h-6 items-center py-0.5 transition-colors hover:text-foreground"
                >
                  {tr("ads.preferencesLink")}
                </button>
              ) : null}
            </div>
          </div>
        </footer>
        {renewOpen ? (
          <Suspense fallback={null}>
            <LazyFreeRenewalDialog open={renewOpen} onOpenChange={setRenewOpen} />
          </Suspense>
        ) : null}
        {adsConfig?.enabled && adsConfig.hasCookieProviders && !isAdmin ? (
          <Suspense fallback={null}>
            <LazyAdConsentBanner hidden={isAdmin} />
          </Suspense>
        ) : null}
        {adsConfig?.enabled && !isAdmin && adblock.detected && !adblock.dismissed ? (
          <Suspense fallback={null}>
            <LazyAdblockNoticeDialog open />
          </Suspense>
        ) : null}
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
