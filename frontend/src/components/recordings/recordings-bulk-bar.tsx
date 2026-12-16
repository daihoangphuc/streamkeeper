import { memo } from "react";
import { ChevronLeft, ChevronRight, Loader2, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
  loading,
  hasNextPage,
  onPrev,
  onNext,
}: {
  offset: number;
  limit: number;
  rowCount: number;
  loading: boolean;
  hasNextPage: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  const tr = useT();

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
        {tr("recordings.paginationPage", { page: Math.floor(offset / limit) + 1 })} ·{" "}
        {rowCount > 0 ? `${offset + 1}–${offset + rowCount}` : tr("recordings.zeroRecordings")}
      </span>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={offset === 0 || loading}
          onClick={onPrev}
        >
          <ChevronLeft className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />{" "}
          {tr("common.previous")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!hasNextPage || loading}
          onClick={onNext}
        >
          {tr("common.next")} <ChevronRight className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
});
