import { useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, Languages, Moon, Sun } from "lucide-react";

import { Button } from "@/components/ui/button";
import { LANG_META_MAP, LANG_OPTIONS, setLang, useLang, useT, type Lang } from "@/lib/i18n";
import { getLocalizedLandingPath, resolveSeoLandingPath } from "@/lib/seo-locales";
import { themeStore, toggleThemeWithTransition } from "@/lib/theme";
import { cn } from "@/lib/utils";

/**
 * 12-language dropdown switcher (persisted in localStorage, synced across tabs).
 * Matches the compact 2-column menu design: uppercase badge + native name + active dot.
 */
export function LangToggle({ className }: { className?: string }) {
  const tr = useT();
  const lang = useLang();
  const navigate = useNavigate();
  const activeMeta = LANG_META_MAP[lang];
  const triggerId = useId();
  const menuId = useId();

  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;

    function onPointerDown(event: PointerEvent) {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    }

    function onFocusIn(event: FocusEvent) {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (event.key === "Tab") {
        setOpen(false);
        return;
      }
      const items = menuRef.current
        ? Array.from(menuRef.current.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
        : [];
      if (items.length === 0) return;
      const currentIdx = items.indexOf(document.activeElement as HTMLElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[(currentIdx + 1 + items.length) % items.length]?.focus({ preventScroll: false });
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        items[(currentIdx - 1 + items.length) % items.length]?.focus({ preventScroll: false });
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0]?.focus({ preventScroll: false });
      } else if (event.key === "End") {
        event.preventDefault();
        items[items.length - 1]?.focus({ preventScroll: false });
      }
    }

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function openAndFocusItem(preferActive = true) {
    setOpen(true);
    window.requestAnimationFrame(() => {
      const container = menuRef.current;
      if (!container) return;
      const target = preferActive
        ? (container.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]') ??
          container.querySelector<HTMLElement>('[role="menuitemradio"]'))
        : container.querySelector<HTMLElement>('[role="menuitemradio"]');
      target?.focus();
    });
  }

  function selectLanguage(code: Lang, viaKeyboard = false) {
    setLang(code);
    setOpen(false);
    const currentLanding =
      typeof window !== "undefined" ? resolveSeoLandingPath(window.location.pathname) : null;
    if (currentLanding) {
      const targetPath = getLocalizedLandingPath(code);
      if (targetPath !== currentLanding.path) {
        if (targetPath === "/") {
          void navigate({ to: "/" });
        } else {
          void navigate({ to: "/$lang", params: { lang: targetPath.slice(1) } });
        }
      }
    }
    if (viaKeyboard) {
      triggerRef.current?.focus();
    }
  }

  return (
    <div ref={containerRef} className={cn("relative", className)}>
      <Button
        ref={triggerRef}
        id={triggerId}
        type="button"
        variant="outline"
        size="sm"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`${tr("shell.langSwitch")} (${activeMeta.nativeName})`}
        title={`${tr("shell.langTitle")}: ${activeMeta.nativeName}`}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) {
              openAndFocusItem(true);
            } else {
              const items =
                menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]');
              items?.[event.key === "ArrowUp" ? items.length - 1 : 0]?.focus();
            }
          }
        }}
        className="touch-44 inline-flex h-9 w-9 shrink-0 items-center justify-center gap-1.5 px-0 text-muted-foreground hover:text-foreground sm:w-auto sm:px-2.5"
      >
        <Languages className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="hidden font-mono text-xs font-semibold leading-none sm:inline">
          {activeMeta.badge}
        </span>
        <ChevronDown
          className={cn(
            "hidden h-3 w-3 shrink-0 opacity-70 transition-transform duration-150 sm:inline",
            open && "rotate-180",
          )}
          aria-hidden="true"
        />
      </Button>

      {open ? (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-labelledby={triggerId}
          className="sk-fade-in absolute end-0 top-[calc(100%+0.5rem)] z-50 max-h-[min(78dvh,472px)] w-52 max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain rounded-2xl border border-border-hover bg-popover p-1.5 text-popover-foreground shadow-(--shadow-popover) backdrop-blur-xl"
        >
          <div role="group" aria-label={tr("shell.langMenu")} className="space-y-0.5">
            {LANG_OPTIONS.map((option) => {
              const isActive = option.code === lang;
              return (
                <button
                  key={option.code}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  onClick={(event) => selectLanguage(option.code, event.detail === 0)}
                  className={cn(
                    "group/item flex w-full items-center gap-3 rounded-lg px-3 py-2 text-start text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isActive
                      ? "bg-primary/12 text-primary"
                      : "text-popover-foreground hover:bg-muted/70",
                  )}
                >
                  <span
                    className={cn(
                      "w-6 shrink-0 font-mono text-xs font-bold tracking-tight",
                      isActive ? "text-primary" : "text-foreground",
                    )}
                  >
                    {option.badge}
                  </span>
                  <span
                    className={cn(
                      "min-w-0 flex-1 text-start leading-snug",
                      isActive
                        ? "font-semibold text-primary"
                        : "text-muted-foreground group-hover/item:text-foreground",
                    )}
                  >
                    <bdi lang={option.code} dir={option.dir}>
                      {option.nativeName}
                    </bdi>
                  </span>
                  {isActive ? (
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full bg-primary-fill"
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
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
      aria-pressed={dark}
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
