import { Suspense, lazy, useState, useSyncExternalStore } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Languages, LogOut, Moon, Sun } from "lucide-react";
import { toast } from "sonner";
import { purgeGlobalQueryCache } from "@/lib/queries";
import { Button } from "@/components/ui/button";
import { themeStore, toggleThemeWithTransition } from "@/lib/theme";
import { setLang, useLang, useT } from "@/lib/i18n";
import { useAuth0 } from "@/lib/auth0";
import { setApiKeyCredential } from "@/lib/auth-token";
import { logoutBff, useBffSession } from "@/lib/bff-auth";
import { cn } from "@/lib/utils";

const LazyConfirmDialog = lazy(() =>
  import("@/components/confirm-dialog").then((m) => ({ default: m.ConfirmDialog })),
);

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

/**
 * Nút đăng xuất ở chân sidebar, có modal xác nhận (dùng chung ConfirmDialog vốn
 * đã dùng cho mọi hành động nguy hiểm khác) để tránh bấm nhầm mất API key.
 *
 * Đăng xuất = xoá API key khỏi localStorage rồi về /login. Backend dùng key
 * dài hạn, không có session server-side nên không có gì để revoke từ FE.
 */
export function SidebarLogout({ className }: { className?: string }) {
  const tr = useT();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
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

      {confirming ? (
        <Suspense fallback={null}>
          <LazyConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title={tr("shell.logoutTitle")}
            description={tr("shell.logoutDesc")}
            confirmLabel={tr("shell.logoutConfirm")}
            cancelLabel={tr("shell.logoutStay")}
            destructive
            onConfirm={() => {
              setConfirming(false);
              // Xoá cả API key trong localStorage (chế độ 1 user) lẫn cookie/token.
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
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}
