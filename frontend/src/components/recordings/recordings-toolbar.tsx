import { Search, X } from "lucide-react";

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
import { useLang, useT } from "@/lib/i18n";
import { RECORDINGS_PAGE_SIZES, type RecordingsPageSize } from "@/lib/player-prefs";

const ALL = "__all__";

export function RecordingsToolbar({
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
}) {
  const tr = useT();
  const vi = useLang() !== "en";

  return (
    <section className="panel grid grid-cols-1 gap-3 p-4 sm:flex sm:flex-wrap sm:items-end">
      <div className="relative w-full sm:min-w-[220px] sm:flex-1">
        <label htmlFor="rec-filter-query" className="mb-1 block data-label">
          {vi ? "tìm kiếm" : "search"}
        </label>
        <Search
          className="pointer-events-none absolute left-3 top-[30px] h-4 w-4 text-muted-foreground"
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
              : vi
                ? "Tìm theo tên kênh hoặc tiêu đề…"
                : "Search by channel or title…"
          }
          className="bg-surface pl-9 font-mono"
        />
      </div>

      {showChannelFilter ? (
        <div className="w-full sm:w-auto sm:min-w-[180px]">
          <label htmlFor="rec-filter-target" className="mb-1 block data-label">
            {isAdmin ? "target" : vi ? "Kênh" : "Channel"}
          </label>
          <Select
            value={targetId ?? ALL}
            onValueChange={(v) => onTargetChange(v === ALL ? null : v)}
          >
            <SelectTrigger
              id="rec-filter-target"
              aria-label={isAdmin ? "Target" : vi ? "Kênh" : "Channel"}
              className="bg-surface"
            >
              <SelectValue
                placeholder={
                  isAdmin ? tr("page.recordings.allTargets") : vi ? "Tất cả kênh" : "All channels"
                }
              />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>
                {isAdmin ? tr("recordings.allTargets") : vi ? "Tất cả kênh" : "All channels"}
              </SelectItem>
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

      <div className="grid grid-cols-2 gap-3 sm:contents">
        <div>
          <label htmlFor="rec-filter-from" className="mb-1 block data-label">
            {tr("recordings.fromDate")}
          </label>
          <Input
            id="rec-filter-from"
            type="date"
            value={from}
            max={to || undefined}
            onChange={(e) => onFromChange(e.target.value)}
            className="bg-surface font-mono"
          />
        </div>

        <div>
          <label htmlFor="rec-filter-to" className="mb-1 block data-label">
            {tr("recordings.toDate")}
          </label>
          <Input
            id="rec-filter-to"
            type="date"
            value={to}
            min={from || undefined}
            onChange={(e) => onToChange(e.target.value)}
            className="bg-surface font-mono"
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
              className="bg-surface"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {RECORDINGS_PAGE_SIZES.map((n) => (
                <SelectItem key={n} value={String(n)}>
                  {n} / {vi ? "trang" : "page"}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}

      {filtersActive ? (
        <Button type="button" size="sm" variant="ghost" onClick={onClearFilters}>
          <X className="h-3.5 w-3.5" aria-hidden="true" /> {tr("recordings.clearFilters")}
        </Button>
      ) : null}
    </section>
  );
}
