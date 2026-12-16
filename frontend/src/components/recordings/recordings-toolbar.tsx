import { memo, useId, useState } from "react";
import { ChevronDown, Search, SlidersHorizontal, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { TargetOut } from "@/lib/api-types";
import { useT } from "@/lib/i18n";
import { RECORDINGS_PAGE_SIZES, type RecordingsPageSize } from "@/lib/player-prefs";
import { cn } from "@/lib/utils";

const ALL = "__all__";

export const RecordingsToolbar = memo(function RecordingsToolbar({
  query,
  onQueryChange,
  targetId,
  onTargetChange,
  targets,
  from,
  onFromChange,
  to,
  onToChange,
  limit,
  onLimitChange,
  filtersActive,
  onClearFilters,
  isAdmin = false,
  showChannelFilter = true,
  showLimitSelector = true,
  missingTargetLabel,
}: {
  query: string;
  onQueryChange: (val: string) => void;
  targetId: string | null;
  onTargetChange: (val: string | null) => void;
  targets: TargetOut[];
  from: string;
  onFromChange: (val: string) => void;
  to: string;
  onToChange: (val: string) => void;
  limit: number;
  onLimitChange: (next: RecordingsPageSize) => void;
  filtersActive: boolean;
  onClearFilters: () => void;
  isAdmin?: boolean;
  showChannelFilter?: boolean;
  showLimitSelector?: boolean;
  missingTargetLabel?: string | null;
}) {
  const tr = useT();
  const panelId = useId();
  const targetInList = !targetId || targets.some((t) => t.id === targetId);
  const activeCount = (targetId ? 1 : 0) + (from ? 1 : 0) + (to ? 1 : 0);
  // Mobile only: secondary filters collapse behind one toggle so recordings appear above the fold.
  const [expanded, setExpanded] = useState(activeCount > 0);

  return (
    <section className="panel grid grid-cols-1 gap-3 p-3.5 sm:flex sm:flex-wrap sm:items-end sm:p-4">
      <div className="flex w-full items-end gap-2 sm:min-w-[220px] sm:flex-1">
        <div className="min-w-0 flex-1">
          <label htmlFor="rec-filter-query" className="mb-1 block data-label">
            {tr("recordings.searchLabel")}
          </label>
          <div className="relative">
            <Search
              className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              id="rec-filter-query"
              type="search"
              name="q"
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder={
                isAdmin
                  ? tr("page.recordings.filterPlaceholder")
                  : tr("recordings.searchUserPlaceholder")
              }
              className="bg-input-bg ps-9 text-sm"
            />
          </div>
        </div>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={() => setExpanded((v) => !v)}
          className={cn(
            "relative inline-flex h-11 shrink-0 items-center gap-1.5 rounded-[10px] border px-3 text-xs font-semibold shadow-(--shadow-control) transition-colors sm:hidden",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            expanded || activeCount > 0
              ? "border-cobalt-border bg-cobalt-soft text-foreground"
              : "border-input bg-input-bg text-muted-foreground hover:border-border-hover hover:text-foreground",
          )}
        >
          <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
          <span>{tr("recordings.filtersToggle")}</span>
          {activeCount > 0 ? (
            <span className="grid h-5 min-w-5 place-items-center rounded-full bg-primary-fill px-1 font-mono text-[10px] font-bold tabular-nums text-primary-fill-foreground">
              {activeCount}
            </span>
          ) : (
            <ChevronDown
              className={cn("h-3.5 w-3.5 transition-transform", expanded && "rotate-180")}
              aria-hidden="true"
            />
          )}
        </button>
      </div>

      <div
        id={panelId}
        className={cn("grid grid-cols-1 gap-3 sm:contents", !expanded && "max-sm:hidden")}
      >
        {showChannelFilter ? (
          <div className="w-full sm:w-auto sm:min-w-[180px]">
            <label htmlFor="rec-filter-target" className="mb-1 block data-label">
              {isAdmin ? "target" : tr("recordings.channelLabel")}
            </label>
            <Select
              value={targetId ?? ALL}
              onValueChange={(v) => onTargetChange(v === ALL ? null : v)}
            >
              <SelectTrigger
                id="rec-filter-target"
                aria-label={isAdmin ? "Target" : tr("recordings.channelLabel")}
                className="bg-input-bg"
              >
                <SelectValue
                  placeholder={
                    isAdmin ? tr("page.recordings.allTargets") : tr("recordings.allChannels")
                  }
                />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>
                  {isAdmin ? tr("recordings.allTargets") : tr("recordings.allChannels")}
                </SelectItem>
                {!targetInList && targetId ? (
                  <SelectItem value={targetId}>
                    {missingTargetLabel || `#${targetId.slice(0, 8)}`}
                  </SelectItem>
                ) : null}
                {targets.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {isAdmin
                      ? `@${t.username}`
                      : t.display_name
                        ? `${t.display_name} (@${t.username})`
                        : `@${t.username}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-2.5 sm:contents">
          <div className="min-w-0">
            <label htmlFor="rec-filter-from" className="mb-1 block data-label">
              {tr("recordings.fromDate")}
            </label>
            <Input
              id="rec-filter-from"
              type="date"
              value={from}
              max={to || undefined}
              onChange={(e) => onFromChange(e.target.value)}
              className="min-w-0 bg-input-bg px-2.5 font-mono text-xs sm:px-3.5 sm:text-sm"
            />
          </div>

          <div className="min-w-0">
            <label htmlFor="rec-filter-to" className="mb-1 block data-label">
              {tr("recordings.toDate")}
            </label>
            <Input
              id="rec-filter-to"
              type="date"
              value={to}
              min={from || undefined}
              onChange={(e) => onToChange(e.target.value)}
              className="min-w-0 bg-input-bg px-2.5 font-mono text-xs sm:px-3.5 sm:text-sm"
            />
          </div>
        </div>

        {showLimitSelector ? (
          <div className="w-full sm:w-[120px]">
            <label htmlFor="rec-filter-limit" className="mb-1 block data-label">
              {tr("recordings.perPage")}
            </label>
            <Select
              value={String(limit)}
              onValueChange={(v) => onLimitChange(Number(v) as RecordingsPageSize)}
            >
              <SelectTrigger
                id="rec-filter-limit"
                aria-label={tr("recordings.perPage")}
                className="bg-input-bg"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RECORDINGS_PAGE_SIZES.map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {tr("recordings.perPageOption", { n })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}

        {filtersActive ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onClearFilters}
            className="w-full sm:w-auto"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" /> {tr("recordings.clearFilters")}
          </Button>
        ) : null}
      </div>
    </section>
  );
});
