import { useState, useSyncExternalStore } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Languages, LogOut, Moon, Sun } from "lucide-react";
import { toast } from "sonner";
import { clearApiKey } from "@/lib/api-key-store";
import { purgeGlobalQueryCache } from "@/lib/queries";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { themeStore, toggleTheme } from "@/lib/theme";
import { getLang, setLang } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/** Nút đổi ngôn ngữ VI/EN cho console (persist localStorage). */
export function LangToggle({ className }: { className?: string }) {
  const vi = getLang() === "vi";
  return (
    <button
      type="button"
      onClick={() => setLang(vi ? "en" : "vi")}
      aria-label={vi ? "Switch to English" : "Chuyển sang tiếng Việt"}
      title={vi ? "English" : "Tiếng Việt"}
      className={cn(
        "touch-44 grid h-9 w-9 shrink-0 place-items-center rounded-md border border-border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
        className,
      )}
    >
      <Languages className="h-4 w-4" />
    </button>
  );
}

/** Nút đổi sáng/tối — dùng ở topbar (đứng đầu hàng action) lẫn trang login. */
export function ThemeToggle({ className }: { className?: string }) {
  const theme = useSyncExternalStore(
    themeStore.subscribe,
    themeStore.getSnapshot,
    themeStore.getServerSnapshot,
  );
  const dark = theme === "dark";

  return (
    <button
      type="button"
      onClick={() => toggleTheme()}
      aria-label={dark ? "Chuyển sang giao diện sáng" : "Chuyển sang giao diện tối"}
      title={dark ? "Giao diện sáng" : "Giao diện tối"}
      className={cn(
        "touch-44 grid h-9 w-9 shrink-0 place-items-center rounded-md border border-border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
        className,
      )}
    >
      {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </button>
  );
}

/**
 * Nút đăng xuất ở chân sidebar, có modal xác nhận (dùng chung ConfirmDialog vốn
 * đã dùng cho mọi hành động nguy hiểm khác) để tránh bấm nhầm mất API key.
 *
 * Đăng xuất = xoá API key khỏi localStorage rồi về /login. Backend dùng key
 * dài hạn, không có session server-side nên không có gì để revoke từ FE.
 */
import { isAuth0Configured, useAuth0 } from "@/lib/auth0";
import { setExplicitAuth0Token } from "@/lib/auth-token";

export function SidebarLogout({ className }: { className?: string }) {
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const auth0Configured = isAuth0Configured();

  let auth0Logout: (() => void) | null = null;
  let auth0Authenticated = false;

  if (auth0Configured) {
    try {
      const auth0 = useAuth0();
      auth0Authenticated = auth0.isAuthenticated;
      auth0Logout = () =>
        auth0.logout({
          logoutParams: { returnTo: window.location.origin + "/login" },
        });
    } catch {
      // Ignore
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setConfirming(true)}
        aria-label="Đăng xuất"
        title="Đăng xuất"
        className={cn(
          "touch-44 grid h-9 w-9 shrink-0 place-items-center rounded-md border border-sidebar-border text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive",
          className,
        )}
      >
        <LogOut className="h-4 w-4" />
      </button>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Đăng xuất khỏi console?"
        description="Phiên làm việc hiện tại sẽ kết thúc. Bạn sẽ quay về màn hình đăng nhập."
        confirmLabel="Đăng xuất"
        cancelLabel="Ở lại"
        destructive
        onConfirm={() => {
          setConfirming(false);
          clearApiKey();
          setExplicitAuth0Token(null);
          purgeGlobalQueryCache();
          toast.success("Đã đăng xuất", { description: "Phiên làm việc đã kết thúc an toàn." });
          if (auth0Authenticated && auth0Logout) {
            auth0Logout();
          } else {
            void navigate({ to: "/login" });
          }
        }}
      />
    </>
  );
}
