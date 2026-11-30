import { Link, useRouterState } from "@tanstack/react-router";
import { ArrowRight, Radio } from "lucide-react";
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

export function PublicPageShell({ children, maxWidthClass = "max-w-6xl" }: PublicPageShellProps) {
  const lang = useLang();
  const vi = lang === "vi";
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isAuthenticated = usePublicAuthState();

  const navLinks = [
    { to: "/pricing", label: vi ? "Bảng giá" : "Pricing" },
    { to: "/privacy", label: vi ? "Bảo mật" : "Privacy" },
    { to: "/terms", label: vi ? "Điều khoản" : "Terms" },
  ] as const;

  return (
    <div className="min-app-frame flex w-full flex-col overflow-y-auto bg-background text-foreground">
      <header className="sticky top-0 z-30 border-b border-border/80 bg-background/85 backdrop-blur-md">
        <div
          className={cn(
            "mx-auto flex h-14 w-full items-center justify-between gap-3 px-4 sm:px-6",
            maxWidthClass,
          )}
        >
          <div className="flex items-center gap-6">
            <Link
              to={isAuthenticated ? "/" : "/login"}
              className="flex items-center gap-2.5 text-foreground transition-opacity hover:opacity-90"
            >
              <span className="grid h-8 w-8 place-items-center rounded-lg bg-primary text-primary-foreground shadow-sm">
                <Radio className="h-4 w-4" aria-hidden="true" />
              </span>
              <div className="leading-none">
                <div className="text-sm font-bold tracking-tight">StreamKeeper</div>
                <div className="mt-0.5 text-[10px] font-medium text-muted-foreground">
                  {vi ? "Ghi hình trực tuyến" : "Broadcast Archive"}
                </div>
              </div>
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
                      "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                      active
                        ? "bg-primary/10 text-primary"
                        : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                    )}
                  >
                    {item.label}
                  </Link>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2">
            <LangToggle />
            <ThemeToggle />
            <Button asChild size="sm" className="ml-1 h-8 gap-1.5 px-3 text-xs sm:text-sm">
              <Link to={isAuthenticated ? "/" : "/login"}>
                <span>
                  {isAuthenticated
                    ? vi
                      ? "Bảng điều khiển"
                      : "Console"
                    : vi
                      ? "Đăng nhập"
                      : "Sign in"}
                </span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </div>

        {/* Mobile sub-navigation bar */}
        <div className="border-t border-border/60 bg-surface/60 md:hidden">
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
                    "shrink-0 rounded-full px-3 py-1 text-xs font-medium transition-colors",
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

      <footer className="border-t border-border/80 bg-surface/40">
        <div
          className={cn(
            "mx-auto flex w-full flex-col items-center justify-between gap-3 px-4 py-6 text-xs text-muted-foreground sm:flex-row sm:px-6",
            maxWidthClass,
          )}
        >
          <div className="flex items-center gap-2">
            <span className="font-semibold text-foreground">StreamKeeper</span>
            <span aria-hidden="true">·</span>
            <span>
              {vi
                ? "Hệ thống ghi hình & lưu trữ livestream tự động"
                : "Automated livestream archiving platform"}
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-4">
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
