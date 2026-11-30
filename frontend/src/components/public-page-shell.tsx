import { Link, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { LangToggle, ThemeToggle } from "@/components/user-menu";
import { useLang } from "@/lib/i18n";
import { usePublicAuthState } from "@/lib/use-public-auth";
import { cn } from "@/lib/utils";

interface PublicPageShellProps {
  children: ReactNode;
  maxWidthClass?: string;
}

export function PublicPageShell({ children, maxWidthClass = "max-w-7xl" }: PublicPageShellProps) {
  const lang = useLang();
  const vi = lang === "vi";
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isAuthenticated = usePublicAuthState();

  const navLinks = [
    { to: "/", label: vi ? "Trang chủ" : "Home" },
    { to: "/pricing", label: vi ? "Bảng giá" : "Pricing" },
    { to: "/privacy", label: vi ? "Bảo mật" : "Privacy" },
    { to: "/terms", label: vi ? "Điều khoản" : "Terms" },
  ] as const;

  return (
    <div className="min-app-frame flex w-full flex-col overflow-y-auto bg-background text-foreground">
      <header className="sticky top-0 z-30 border-b border-border bg-background/85 backdrop-blur">
        <div
          className={cn(
            "mx-auto flex h-16 w-full items-center justify-between gap-3 px-4 sm:px-6 lg:h-20",
            maxWidthClass,
          )}
        >
          <div className="flex min-w-0 items-center gap-6 lg:gap-8">
            <Link
              to="/"
              aria-label="StreamKeeper"
              className="inline-flex shrink-0 items-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <img
                src="/logo.svg"
                alt="StreamKeeper"
                width={160}
                height={40}
                className="h-9 w-auto sm:h-10"
              />
            </Link>

            <nav
              aria-label={vi ? "Điều hướng trang công khai" : "Public navigation"}
              className="hidden items-center gap-1 md:flex"
            >
              {navLinks.map((item) => {
                const active = pathname === item.to;
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "relative rounded-md px-3 py-2 text-sm font-medium transition-colors",
                      active
                        ? "bg-muted text-foreground before:absolute before:inset-x-3 before:-bottom-[1px] before:h-0.5 before:bg-primary"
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
            <LangToggle />
            <ThemeToggle />
            {isAuthenticated ? (
              <Button asChild size="sm" className="ml-1">
                <Link to="/dashboard">{vi ? "Bảng điều khiển" : "Console"}</Link>
              </Button>
            ) : (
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
            )}
          </div>
        </div>

        {/* Mobile sub-navigation bar */}
        <div className="border-t border-border bg-surface/60 md:hidden">
          <nav
            aria-label={vi ? "Điều hướng di động" : "Mobile navigation"}
            className="mx-auto flex items-center gap-1 overflow-x-auto px-4 py-1.5"
          >
            {navLinks.map((item) => {
              const active = pathname === item.to;
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "shrink-0 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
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

      <main className="flex-1">
        <div className={cn("mx-auto w-full px-4 py-8 sm:px-6 sm:py-12", maxWidthClass)}>
          {children}
        </div>
      </main>

      <footer className="border-t border-border bg-surface/40">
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
              className="h-7 w-auto"
            />
            <span>
              {vi
                ? "Hệ thống ghi hình và lưu trữ livestream tự động"
                : "Automated livestream archiving platform"}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <Link to="/" className="transition-colors hover:text-foreground">
              {vi ? "Trang chủ" : "Home"}
            </Link>
            <Link to="/pricing" className="transition-colors hover:text-foreground">
              {vi ? "Bảng giá" : "Pricing"}
            </Link>
            <Link to="/privacy" className="transition-colors hover:text-foreground">
              {vi ? "Chính sách bảo mật" : "Privacy Policy"}
            </Link>
            <Link to="/terms" className="transition-colors hover:text-foreground">
              {vi ? "Điều khoản dịch vụ" : "Terms of Service"}
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
