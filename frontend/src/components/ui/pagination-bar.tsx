import { memo, useId, useState, type FormEvent } from "react";
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import {
  buildPaginationTokens,
  clampPage,
  computeTotalPages,
  parsePageJumpInput,
} from "@/lib/pagination";
import { cn } from "@/lib/utils";

export interface PaginationBarProps {
  /** 1-based current page number. */
  page: number;
  /** Number of items per page. */
  pageSize: number;
  /** Number of items currently rendered on this page. */
  rowCount: number;
  /** Exact total count from the server when available, or null for unknown total. */
  total?: number | null;
  /** Whether a next page exists (used when total is unknown). */
  hasNextPage?: boolean;
  /** True while transitioning pages (e.g. TanStack Query isPlaceholderData). */
  loading?: boolean;
  /** Compact variant for dense panels and table footers. */
  compact?: boolean;
  /** Optional unit label appended in summary text (e.g. "users"). */
  itemLabel?: string;
  /** Optional className on the outer <nav>. */
  className?: string;
  onPageChange: (nextPage: number) => void;
}

export const PaginationBar = memo(function PaginationBar({
  page,
  pageSize,
  rowCount,
  total = null,
  hasNextPage,
  loading = false,
  compact = false,
  itemLabel,
  className,
  onPageChange,
}: PaginationBarProps) {
  const tr = useT();
  const jumpId = useId();
  const [jumpDraft, setJumpDraft] = useState("");

  const safePageSize = Math.max(1, Math.floor(pageSize));
  const totalPages = computeTotalPages(total, safePageSize);
  const currentPage = clampPage(page, totalPages);
  const canGoPrev = currentPage > 1 && !loading;
  const canGoNext =
    !loading && (totalPages !== null ? currentPage < totalPages : Boolean(hasNextPage));

  const offset = (currentPage - 1) * safePageSize;
  const rangeStart = rowCount > 0 ? offset + 1 : 0;
  const rangeEnd = rowCount > 0 ? offset + rowCount : 0;

  const tokens =
    totalPages !== null && totalPages > 1 ? buildPaginationTokens(currentPage, totalPages, 1) : [];
  const showJumpForm = !compact && totalPages !== null && totalPages > 5;

  const goTo = (target: number) => {
    const next = clampPage(target, totalPages);
    if (next !== currentPage && !loading) {
      onPageChange(next);
    }
  };

  const handleJumpSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const parsed = parsePageJumpInput(jumpDraft, totalPages);
    if (parsed !== null && parsed !== currentPage && !loading) {
      onPageChange(parsed);
    }
    setJumpDraft("");
  };

  const btnSize = compact ? "xs" : "sm";
  const iconCls = "h-3.5 w-3.5";
  const numBtnCls = compact
    ? "min-w-7 px-1.5 font-mono text-[11px] tabular-nums"
    : "min-w-9 px-2 font-mono text-xs tabular-nums";

  const summaryText =
    rowCount > 0 && total !== null
      ? `${tr("pagination.showingRange", {
          start: rangeStart.toLocaleString(),
          end: rangeEnd.toLocaleString(),
          total: total.toLocaleString(),
        })}${itemLabel ? ` ${itemLabel}` : ""}`
      : rowCount > 0
        ? `${tr("recordings.paginationPage", { page: currentPage })} · ${rangeStart.toLocaleString()}–${rangeEnd.toLocaleString()}`
        : tr("recordings.zeroRecordings");

  return (
    <nav
      aria-label={tr("pagination.navAria")}
      className={cn("flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5", className)}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] tabular-nums text-muted-foreground">
        <span>{summaryText}</span>
        {totalPages !== null && totalPages > 1 ? (
          <>
            <span aria-hidden="true">·</span>
            <span>
              {tr("pagination.pageOf", {
                page: currentPage.toLocaleString(),
                totalPages: totalPages.toLocaleString(),
              })}
            </span>
          </>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {totalPages !== null && totalPages > 2 ? (
          <Button
            type="button"
            size={btnSize}
            variant="outline"
            disabled={!canGoPrev}
            onClick={() => goTo(1)}
            aria-label={tr("pagination.firstPage")}
            title={tr("pagination.firstPage")}
            className="px-2"
          >
            <ChevronsLeft className={cn("rtl-flip", iconCls)} aria-hidden="true" />
          </Button>
        ) : null}

        <Button
          type="button"
          size={btnSize}
          variant="outline"
          disabled={!canGoPrev}
          onClick={() => goTo(currentPage - 1)}
          aria-label={tr("common.previous")}
          title={tr("common.previous")}
          className={cn(totalPages !== null && totalPages > 1 && "px-2 sm:px-2.5")}
        >
          <ChevronLeft className={cn("rtl-flip", iconCls)} aria-hidden="true" />
          <span className={totalPages !== null && totalPages > 1 ? "hidden md:inline" : undefined}>
            {tr("common.previous")}
          </span>
        </Button>

        {tokens.length > 0 ? (
          <>
            <div className="hidden items-center gap-1 sm:flex">
              {tokens.map((token) =>
                typeof token === "number" ? (
                  <Button
                    key={token}
                    type="button"
                    size={btnSize}
                    variant={token === currentPage ? "default" : "outline"}
                    disabled={loading}
                    aria-label={tr("pagination.pageLabel", { page: token })}
                    aria-current={token === currentPage ? "page" : undefined}
                    onClick={() => goTo(token)}
                    className={numBtnCls}
                  >
                    {token}
                  </Button>
                ) : (
                  <span
                    key={token}
                    aria-hidden="true"
                    className="inline-flex min-w-6 select-none items-center justify-center font-mono text-xs text-muted-foreground"
                  >
                    …
                  </span>
                ),
              )}
            </div>
            <span
              className="inline-flex items-center px-2 font-mono text-xs font-medium tabular-nums text-foreground sm:hidden"
              aria-current="page"
            >
              {currentPage} / {totalPages}
            </span>
          </>
        ) : null}

        <Button
          type="button"
          size={btnSize}
          variant="outline"
          disabled={!canGoNext}
          onClick={() => goTo(currentPage + 1)}
          aria-label={tr("common.next")}
          title={tr("common.next")}
          className={cn(totalPages !== null && totalPages > 1 && "px-2 sm:px-2.5")}
        >
          <span className={totalPages !== null && totalPages > 1 ? "hidden md:inline" : undefined}>
            {tr("common.next")}
          </span>
          <ChevronRight className={cn("rtl-flip", iconCls)} aria-hidden="true" />
        </Button>

        {totalPages !== null && totalPages > 2 ? (
          <Button
            type="button"
            size={btnSize}
            variant="outline"
            disabled={!canGoNext}
            onClick={() => goTo(totalPages)}
            aria-label={tr("pagination.lastPage")}
            title={tr("pagination.lastPage")}
            className="px-2"
          >
            <ChevronsRight className={cn("rtl-flip", iconCls)} aria-hidden="true" />
          </Button>
        ) : null}

        {showJumpForm ? (
          <form
            onSubmit={handleJumpSubmit}
            className="ms-1 hidden items-center gap-1.5 border-s border-border-subtle ps-2.5 lg:flex"
          >
            <label htmlFor={jumpId} className="sr-only">
              {tr("pagination.goToPage")}
            </label>
            <input
              id={jumpId}
              type="number"
              inputMode="numeric"
              min={1}
              max={totalPages}
              value={jumpDraft}
              onChange={(e) => setJumpDraft(e.target.value)}
              placeholder={`${currentPage}/${totalPages}`}
              aria-label={tr("pagination.goToPage")}
              disabled={loading}
              className="h-9 w-16 rounded-[10px] border border-border-subtle bg-input-bg px-2 text-center font-mono text-xs tabular-nums text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            />
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={loading || jumpDraft.trim() === ""}
            >
              {tr("pagination.go")}
            </Button>
          </form>
        ) : null}
      </div>
    </nav>
  );
});
