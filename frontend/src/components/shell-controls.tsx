import { useSyncExternalStore } from "react";
import { Languages, Moon, Sun } from "lucide-react";

import { Button } from "@/components/ui/button";
import { setLang, useLang, useT } from "@/lib/i18n";
import { themeStore, toggleThemeWithTransition } from "@/lib/theme";
import { cn } from "@/lib/utils";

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
        if (window.innerWidth >= 768 && window.matchMedia("(pointer: fine)").matches) {
          const rect = e.currentTarget.getBoundingClientRect();
          toggleThemeWithTransition({
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          });
          return;
        }
        toggleThemeWithTransition();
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
