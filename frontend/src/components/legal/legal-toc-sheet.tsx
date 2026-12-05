import { Link } from "@tanstack/react-router";
import { ArrowUp } from "lucide-react";
import type { MouseEvent, RefObject } from "react";

import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

import type { LegalSection } from "./legal-document-page";

function formatIndex(index: number): string {
  return String(index + 1).padStart(2, "0");
}

export default function LegalTocSheet({
  open,
  onOpenChange,
  title,
  vi,
  sections,
  activeId,
  siblingTo,
  siblingLabel,
  pendingSheetActionRef,
  onAnchorClick,
  onScrollToTop,
  onJumpToSection,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  title: string;
  vi: boolean;
  sections: readonly LegalSection[];
  activeId: string;
  siblingTo: string;
  siblingLabel: string;
  pendingSheetActionRef: RefObject<{ type: "section"; id: string } | { type: "top" } | null>;
  onAnchorClick: (e: MouseEvent<HTMLAnchorElement>, id: string) => void;
  onScrollToTop: () => void;
  onJumpToSection: (id: string) => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        onCloseAutoFocus={(e) => {
          const pending = pendingSheetActionRef.current;
          if (!pending) return;
          pendingSheetActionRef.current = null;
          e.preventDefault();
          window.requestAnimationFrame(() => {
            if (pending.type === "top") {
              onScrollToTop();
            } else {
              onJumpToSection(pending.id);
            }
          });
        }}
        className="flex max-h-[80dvh] flex-col gap-0 rounded-t-xl border-t border-border bg-surface p-0"
      >
        <div className="border-b border-border px-5 py-4 pr-12">
          <SheetTitle className="text-base font-bold tracking-tight">
            {vi ? "Mục lục tài liệu" : "Document contents"}
          </SheetTitle>
          <SheetDescription className="mt-0.5 text-xs">{title}</SheetDescription>
        </div>

        <nav
          aria-label={vi ? "Danh sách mục tài liệu" : "Document sections"}
          className="flex-1 space-y-1 overflow-y-auto overscroll-contain px-3 py-3"
        >
          {sections.map((sec, idx) => {
            const isActive = activeId === sec.id;
            const num = formatIndex(idx);
            return (
              <a
                key={sec.id}
                href={`#${sec.id}`}
                aria-current={isActive ? "location" : undefined}
                onClick={(e) => onAnchorClick(e, sec.id)}
                className={cn(
                  "relative flex min-h-11 items-center gap-3 rounded-md px-3 py-2.5 text-sm transition-colors",
                  isActive
                    ? "bg-muted font-semibold text-foreground"
                    : "font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute inset-y-2 left-0 w-0.5 rounded-r-full bg-primary transition-opacity",
                    isActive ? "opacity-100" : "opacity-0",
                  )}
                />
                <span
                  className={cn(
                    "shrink-0 font-mono text-xs tabular-nums",
                    isActive ? "font-semibold text-primary" : "text-muted-foreground",
                  )}
                >
                  {num}
                </span>
                <span className="min-w-0 flex-1 leading-snug">{sec.shortTitle}</span>
              </a>
            );
          })}
        </nav>

        <div className="safe-bottom flex items-center justify-between gap-2 border-t border-border bg-surface-2/50 px-4 py-3">
          <button
            type="button"
            onClick={() => {
              pendingSheetActionRef.current = { type: "top" };
              onOpenChange(false);
            }}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{vi ? "Về đầu trang" : "Back to top"}</span>
          </button>

          <Button asChild variant="outline" size="sm">
            <Link to={siblingTo} onClick={() => onOpenChange(false)}>
              {siblingLabel}
            </Link>
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
