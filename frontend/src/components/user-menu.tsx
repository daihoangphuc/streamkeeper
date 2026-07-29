import { useSyncExternalStore } from "react";
import { useNavigate } from "@tanstack/react-router";
import { LogOut, Moon, Sun } from "lucide-react";
import { toast } from "sonner";
import { clearApiKey } from "@/lib/api-key-store";
import { themeStore, toggleTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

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
        "grid h-9 w-9 shrink-0 place-items-center rounded-md border border-border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
        className,
      )}
    >
      {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </button>
  );
}

/**
 * Nút đăng xuất, nằm ở chân sidebar (trước đây nằm trên topbar cùng API key đã che).
 *
 * Đăng xuất = xoá API key khỏi localStorage rồi về /login. Backend dùng key
 * dài hạn, không có session server-side nên không có gì để revoke từ FE.
 */
export function SidebarLogout({ className }: { className?: string }) {
  const navigate = useNavigate();

  return (
    <button
      type="button"
      onClick={() => {
        clearApiKey();
        toast.success("Đã đăng xuất", { description: "API key đã bị xoá khỏi trình duyệt." });
        void navigate({ to: "/login" });
      }}
      aria-label="Đăng xuất"
      title="Đăng xuất"
      className={cn(
        "grid h-9 w-9 shrink-0 place-items-center rounded-md border border-sidebar-border text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive",
        className,
      )}
    >
      <LogOut className="h-4 w-4" />
    </button>
  );
}
