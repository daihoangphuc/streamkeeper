import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, Film, Radio } from "lucide-react";

import { useT } from "@/lib/i18n";

const MENU_MIN_WIDTH = 248;
const MENU_ESTIMATED_HEIGHT = 176;
const VIEWPORT_MARGIN = 12;
const MENU_OFFSET = 6;

export type TargetActionMenuProps = {
  targetId?: string | null;
  username: string;
  displayName?: string | null;
  status?: string | null;
  recordingCount?: number;
  align?: "start" | "end";
  triggerClassName?: string;
  triggerAriaLabel?: string;
  children: ReactNode | ((state: { open: boolean }) => ReactNode);
};

type MenuPosition = {
  top: number;
  left: number;
  width: number;
  placedAbove: boolean;
};

function computeMenuPosition(
  anchor: DOMRect,
  menuRect: DOMRect | null,
  align: "start" | "end",
): MenuPosition {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
  const vh = typeof window !== "undefined" ? window.innerHeight : 768;
  const maxWidth = Math.max(200, vw - VIEWPORT_MARGIN * 2);
  const width = Math.min(maxWidth, Math.max(MENU_MIN_WIDTH, menuRect?.width ?? MENU_MIN_WIDTH));
  const height = menuRect?.height ?? MENU_ESTIMATED_HEIGHT;

  const spaceBelow = vh - anchor.bottom - VIEWPORT_MARGIN;
  const spaceAbove = anchor.top - VIEWPORT_MARGIN;
  const placedAbove = spaceBelow < height + MENU_OFFSET && spaceAbove > spaceBelow;

  const rawTop = placedAbove ? anchor.top - height - MENU_OFFSET : anchor.bottom + MENU_OFFSET;
  const top = Math.max(VIEWPORT_MARGIN, Math.min(vh - height - VIEWPORT_MARGIN, rawTop));

  const rawLeft = align === "end" ? anchor.right - width : anchor.left;
  const left = Math.max(VIEWPORT_MARGIN, Math.min(vw - width - VIEWPORT_MARGIN, rawLeft));

  return { top, left, width, placedAbove };
}

/**
 * Reusable viewport-aware dropdown menu for any target handle/row on Overview.
 * Offers two direct routes:
 *   1) `/recordings?target=<id>` (or `/recordings?q=<username>` fallback)
 *   2) `/targets/<id>` (disabled cleanly when the target is archived)
 */
export function TargetActionMenu({
  targetId,
  username,
  displayName,
  status,
  recordingCount,
  align = "start",
  triggerClassName,
  triggerAriaLabel,
  children,
}: TargetActionMenuProps) {
  const tr = useT();
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const focusFirstOnOpenRef = useRef(false);

  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<MenuPosition | null>(null);

  const isArchived = status === "archived";
  const canOpenTarget = Boolean(targetId) && !isArchived;

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const anchor = trigger.getBoundingClientRect();
    const menuRect = menuRef.current?.getBoundingClientRect() ?? null;
    setPos(computeMenuPosition(anchor, menuRect, align));
  }, [align]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    if (focusFirstOnOpenRef.current) {
      focusFirstOnOpenRef.current = false;
      const first = menuRef.current?.querySelector<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"])',
      );
      first?.focus({ preventScroll: true });
    }
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;

    function handlePointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    }

    function handleKeyDown(event: KeyboardEvent) {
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
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const items = menuRef.current
        ? Array.from(
            menuRef.current.querySelectorAll<HTMLElement>(
              '[role="menuitem"]:not([aria-disabled="true"])',
            ),
          )
        : [];
      if (items.length === 0) return;
      event.preventDefault();
      const idx = items.indexOf(document.activeElement as HTMLElement);
      if (event.key === "Home") {
        items[0]?.focus({ preventScroll: true });
      } else if (event.key === "End") {
        items[items.length - 1]?.focus({ preventScroll: true });
      } else if (event.key === "ArrowDown") {
        items[(idx + 1 + items.length) % items.length]?.focus({ preventScroll: true });
      } else if (event.key === "ArrowUp") {
        items[(idx - 1 + items.length) % items.length]?.focus({ preventScroll: true });
      }
    }

    function handleViewportChange(event: Event) {
      if (event.type === "scroll" && menuRef.current?.contains(event.target as Node)) {
        return;
      }
      setOpen(false);
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [open]);

  function handleTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      if (!open) {
        focusFirstOnOpenRef.current = true;
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setOpen(true);
        }
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        const first = menuRef.current?.querySelector<HTMLElement>(
          '[role="menuitem"]:not([aria-disabled="true"])',
        );
        first?.focus({ preventScroll: true });
      }
    }
  }

  const recordingsSearch = targetId ? { target: targetId } : { q: username };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={triggerAriaLabel ?? tr("overview.targetMenu.openAria", { username })}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((prev) => !prev);
        }}
        onKeyDown={handleTriggerKeyDown}
        className={triggerClassName}
      >
        {typeof children === "function" ? children({ open }) : children}
      </button>

      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menuRef}
              id={menuId}
              role="menu"
              aria-label={tr("overview.targetMenu.openAria", { username })}
              style={
                pos
                  ? {
                      position: "fixed",
                      top: pos.top,
                      left: pos.left,
                      minWidth: pos.width,
                      transformOrigin: pos.placedAbove
                        ? align === "end"
                          ? "bottom right"
                          : "bottom left"
                        : align === "end"
                          ? "top right"
                          : "top left",
                    }
                  : { position: "fixed", visibility: "hidden", top: 0, left: 0 }
              }
              className="sk-fade-in z-[9999] max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-2xl border border-border-hover bg-popover p-1.5 text-popover-foreground shadow-(--shadow-popover) backdrop-blur-xl"
            >
              <div className="flex items-center justify-between gap-2 px-2.5 py-2">
                <div className="min-w-0">
                  <div className="truncate font-mono text-xs font-semibold text-foreground">
                    @{username}
                  </div>
                  {displayName && displayName.toLowerCase() !== username.toLowerCase() ? (
                    <div className="truncate text-[11px] text-muted-foreground">{displayName}</div>
                  ) : null}
                </div>
                {isArchived ? (
                  <span className="shrink-0 rounded-md border border-border-subtle bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    {tr("overview.targetMenu.archivedBadge")}
                  </span>
                ) : null}
              </div>

              <hr aria-hidden="true" className="my-1 border-border-subtle" />

              <div className="space-y-0.5">
                <Link
                  role="menuitem"
                  to="/recordings"
                  search={recordingsSearch}
                  onClick={() => setOpen(false)}
                  className="group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-start transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-coral-border bg-coral-soft text-coral-text">
                    <Film className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <span className="truncate">{tr("overview.targetMenu.recordings")}</span>
                      {typeof recordingCount === "number" ? (
                        <span className="rounded-md bg-surface-2 px-1.5 py-px font-mono text-[10px] font-medium tabular-nums text-muted-foreground">
                          {recordingCount}
                        </span>
                      ) : null}
                    </span>
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {tr("overview.targetMenu.recordingsDesc", { username })}
                    </span>
                  </span>
                  <ArrowUpRight
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-primary"
                    aria-hidden="true"
                  />
                </Link>

                {canOpenTarget && targetId ? (
                  <Link
                    role="menuitem"
                    to="/targets/$id"
                    params={{ id: targetId }}
                    onClick={() => setOpen(false)}
                    className="group flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-start transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-cobalt-border bg-cobalt-soft text-cobalt-text">
                      <Radio className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-semibold text-foreground">
                        {tr("overview.targetMenu.details")}
                      </span>
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {tr("overview.targetMenu.detailsDesc")}
                      </span>
                    </span>
                    <ArrowUpRight
                      className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-foreground"
                      aria-hidden="true"
                    />
                  </Link>
                ) : (
                  <div
                    role="menuitem"
                    aria-disabled="true"
                    className="flex w-full cursor-not-allowed items-center gap-2.5 rounded-xl px-2.5 py-2 text-start opacity-55"
                  >
                    <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-border-subtle bg-surface-2 text-muted-foreground">
                      <Radio className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                        <span className="truncate">{tr("overview.targetMenu.details")}</span>
                      </span>
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {tr("overview.targetMenu.archivedDesc")}
                      </span>
                    </span>
                  </div>
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
