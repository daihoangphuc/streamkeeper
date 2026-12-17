import { memo, useCallback } from "react";
import { Loader2, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { useT } from "@/lib/i18n";

export const RecordingsBulkBar = memo(function RecordingsBulkBar({
  visibleCount,
  selectedCount,
  allSelected,
  deleting,
  onToggleAll,
  onDeleteSelected,
  onDeselectAll,
}: {
  visibleCount: number;
  selectedCount: number;
  allSelected: boolean;
  deleting: boolean;
  onToggleAll: () => void;
  onDeleteSelected: () => void;
  onDeselectAll: () => void;
}) {
  const tr = useT();

  return (
    // min-h matches the compact control scale so the row never jumps when
    // the delete/deselect buttons appear after the first selection.
    <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2 lg:min-h-9">
      <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground lg:min-h-9">
        <Checkbox
          checked={allSelected}
          onCheckedChange={onToggleAll}
          disabled={visibleCount === 0}
          aria-label={tr("recordings.selectAll").replace("{n}", String(visibleCount))}
        />
        {tr("recordings.selectAll").replace("{n}", String(visibleCount))}
      </label>
      {selectedCount > 0 ? (
        <>
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            {tr("recordings.selected").replace("{n}", String(selectedCount))}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="border-destructive/40 text-destructive hover:bg-destructive/10"
            onClick={onDeleteSelected}
            disabled={deleting}
          >
            {deleting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {tr("recordings.deleteN").replace("{n}", String(selectedCount))}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={onDeselectAll}>
            {tr("recordings.deselect")}
          </Button>
        </>
      ) : null}
    </div>
  );
});

export const RecordingsPagination = memo(function RecordingsPagination({
  offset,
  limit,
  rowCount,
  total = null,
  loading,
  hasNextPage,
  onPrev,
  onNext,
  onPageChange,
}: {
  offset: number;
  limit: number;
  rowCount: number;
  total?: number | null;
  loading: boolean;
  hasNextPage: boolean;
  onPrev: () => void;
  onNext: () => void;
  onPageChange?: (page: number) => void;
}) {
  const safeLimit = Math.max(1, limit);
  const currentPage = Math.floor(offset / safeLimit) + 1;

  const handlePageChange = useCallback(
    (nextPage: number) => {
      if (onPageChange) {
        onPageChange(nextPage);
        return;
      }
      if (nextPage < currentPage) onPrev();
      else if (nextPage > currentPage) onNext();
    },
    [onPageChange, currentPage, onPrev, onNext],
  );

  return (
    <PaginationBar
      page={currentPage}
      pageSize={safeLimit}
      rowCount={rowCount}
      total={total}
      hasNextPage={hasNextPage}
      loading={loading}
      onPageChange={handlePageChange}
    />
  );
});
