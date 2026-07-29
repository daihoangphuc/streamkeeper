import { useSyncExternalStore } from "react";
import { useNavigate } from "@tanstack/react-router";
import { LogOut, Moon, Sun } from "lucide-react";
import { toast } from "sonner";
import { apiKeyStore, clearApiKey, maskApiKey } from "@/lib/api-key-store";
import { themeStore, toggleTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

/** Nút đổi sáng/tối — dùng được ở topbar lẫn trang login. */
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
        "grid h-9 w-9 place-items-center rounded-md border border-border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
        className,
      )}
    >
      {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </button>
  );
}

/**
 * Khối điều khiển phiên làm việc ở góc phải topbar: đổi theme + đăng xuất.
 *
 * Đăng xuất = xoá API key khỏi localStorage rồi về /login. Backend dùng key
 * dài hạn, không có session server-side nên không có gì để revoke từ FE.
 */
export function UserMenu() {
  const navigate = useNavigate();
  const apiKey = useSyncExternalStore(
    apiKeyStore.subscribe,
    apiKeyStore.getSnapshot,
    apiKeyStore.getServerSnapshot,
  );

  return (
    <div className="flex items-center gap-2">
      <span
        className="hidden font-mono text-[11px] text-muted-foreground xl:inline"
        title="API key đang dùng (đã che)"
      >
        {maskApiKey(apiKey)}
      </span>
      <ThemeToggle />
      <button
        type="button"
        onClick={() => {
          clearApiKey();
          toast.success("Đã đăng xuất", { description: "API key đã bị xoá khỏi trình duyệt." });
          void navigate({ to: "/login" });
        }}
        aria-label="Đăng xuất"
        title="Đăng xuất"
        className="grid h-9 w-9 place-items-center rounded-md border border-border text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
      >
        <LogOut className="h-4 w-4" />
      </button>
    </div>
  );
}
