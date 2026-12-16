import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { Grid2X2, List, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import { Topbar } from "@/components/app-shell";
import { AdSlot } from "@/components/ads/ad-slot";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/load-error";
import { MobileCurvedSheet } from "@/components/mobile-curved-sheet";
import { type JoinedRecording, RecordingCard } from "@/components/recordings/recording-card";
import {
  RecordingsBulkBar,
  RecordingsPagination,
} from "@/components/recordings/recordings-bulk-bar";
import { RecordingsListTable } from "@/components/recordings/recordings-list-row";
import { RecordingsToolbar } from "@/components/recordings/recordings-toolbar";
import { Button } from "@/components/ui/button";
import { useDeleteProgressMap } from "@/hooks/use-live-events";
import { describeApiError, stripTrailingSlashes } from "@/lib/api-client";
import type { SessionOut, TargetOut } from "@/lib/api-types";
import { useLang, useT } from "@/lib/i18n";
import {
  loadRecordingsUiPrefs,
  RECORDINGS_PAGE_SIZES,
  type RecordingsPageSize,
  saveRecordingsUiPrefs,
} from "@/lib/player-prefs";
import { getGlobalQueryClient, qk } from "@/lib/queries";
import { formatRecordingTitle } from "@/lib/recording-display";
import { recordingsRepository } from "@/lib/repositories/recordings";
import { sessionsRepository } from "@/lib/repositories/sessions";
import { targetsRepository } from "@/lib/repositories/targets";
import { useCurrentUser } from "@/lib/use-current-user";
import { cn } from "@/lib/utils";

type RecordingsSearch = {
  q?: string;
  target?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
};

/**
 * Danh sach ban ghi.
 *
 * File nay thay cho `routes/recordings.tsx` truoc day. Ly do doi ten: trong
 * TanStack Router, `recordings.tsx` la route CHA cua `recordings.$id.tsx`, ma
 * no lai khong render <Outlet/> -- nen mo /recordings/{id} thi URL doi nhung
 * man hinh van dung yen (dung trieu chung ban gap). Dat ten `recordings.index.tsx`
 * bien no thanh route con cua chinh no o duong dan "/recordings/", con trang
 * chi tiet tro thanh anh em ngang hang.
 */
export const Route = createFileRoute("/recordings/")({
  validateSearch: (search: Record<string, unknown>): RecordingsSearch => {
    const out: RecordingsSearch = {};
    if (typeof search.q === "string" && search.q) out.q = search.q;
    if (typeof search.target === "string" && search.target) out.target = search.target;
    if (typeof search.from === "string" && search.from) out.from = search.from;
    if (typeof search.to === "string" && search.to) out.to = search.to;
    const p = Number(search.page);
    if (Number.isInteger(p) && p > 1) out.page = p;
    const l = Number(search.limit);
    if ((RECORDINGS_PAGE_SIZES as readonly number[]).includes(l)) out.limit = l;
    return out;
  },
  head: () => ({
    meta: [
      { title: "Recordings — StreamKeeper" },
      { name: "description", content: "Archive of captured live sessions." },
      { property: "og:title", content: "Recordings — StreamKeeper" },
      { property: "og:description", content: "Archive of captured live sessions." },
    ],
  }),
  component: RecordingsPage,
});

function scrollToTopAccessible() {
  if (typeof window === "undefined") return;
  const reduced =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
}

const SESSION_CACHE_MAX = 500;

function getSessionCache(): Map<string, SessionOut> {
  const qc = getGlobalQueryClient();
  const existing = qc?.getQueryData<Map<string, SessionOut>>(qk.sessionsLookup());
  if (existing) return existing;
  const fresh = new Map<string, SessionOut>();
  qc?.setQueryData(qk.sessionsLookup(), fresh);
  return fresh;
}

function cacheSession(cache: Map<string, SessionOut>, s: SessionOut) {
  if (!cache.has(s.id) && cache.size >= SESSION_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(s.id, s);
}

function useRecordingsPage(params: {
  limit: number;
  offset: number;
  targetId: string | null;
  q: string;
  from: string;
  to: string;
}) {
  const key = qk.recordingsPage({
    limit: params.limit,
    offset: params.offset,
    targetId: params.targetId ?? null,
    q: params.q.trim().toLowerCase(),
    from: params.from,
    to: params.to,
  });

  const query = useQuery<{
    rows: JoinedRecording[];
    pageLength: number;
    targets: TargetOut[];
    hasMore: boolean;
  }>({
    queryKey: key,
    queryFn: async () => {
      const qc = getGlobalQueryClient();
      const fetchTargets = qc
        ? qc.fetchQuery({
            queryKey: qk.targets(),
            queryFn: () => targetsRepository.list(),
            staleTime: 60_000,
          })
        : targetsRepository.list();

      const [page, targets] = await Promise.all([
        recordingsRepository.listPage({
          limit: params.limit,
          offset: params.offset,
          target_id: params.targetId ?? undefined,
          q: params.q.trim() || undefined,
          date_from: params.from || undefined,
          date_to: params.to || undefined,
        }),
        fetchTargets,
      ]);

      const recordings = page.rows;
      const sessionCache = getSessionCache();
      const missingSessionIds = [
        ...new Set(recordings.filter((r) => !r.target_id).map((r) => r.session_id)),
      ].filter((id) => !sessionCache.has(id));
      if (missingSessionIds.length > 0) {
        const fetched = await sessionsRepository.getMany(missingSessionIds);
        for (const s of fetched) cacheSession(sessionCache, s);
      }

      const targetById = new Map(targets.map((t) => [t.id, t]));
      const rows = recordings.map((recording) => {
        const session =
          sessionCache.get(recording.session_id) ??
          (recording.target_id
            ? ({
                id: recording.session_id,
                target_id: recording.target_id,
                title: recording.title ?? null,
                started_at: recording.session_started_at ?? null,
                status: "completed",
                created_at: recording.created_at,
              } as SessionOut)
            : null);
        const resolvedTargetId = recording.target_id ?? session?.target_id ?? null;
        return {
          recording,
          session,
          target: resolvedTargetId ? (targetById.get(resolvedTargetId) ?? null) : null,
        };
      });
      return { rows, pageLength: recordings.length, targets, hasMore: page.hasMore };
    },
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  return {
    data: query.data ?? null,
    error: query.error ?? null,
    loading: query.isFetching,
    initialLoading: query.isPending && query.data === undefined,
    refetch: () => void query.refetch(),
  };
}

function RecordingsPage() {
  const tr = useT();
  const lang = useLang();
  const initialSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const { isAdmin } = useCurrentUser();
  const [uiPrefs] = useState(() => loadRecordingsUiPrefs());
  const [limit, setLimit] = useState<number>(initialSearch.limit ?? uiPrefs.limit);
  const [offset, setOffset] = useState<number>(
    ((initialSearch.page ?? 1) - 1) * (initialSearch.limit ?? uiPrefs.limit),
  );
  const [view, setView] = useState<"grid" | "list">(uiPrefs.view);
  const [query, setQuery] = useState(initialSearch.q ?? "");
  const [debouncedQuery, setDebouncedQuery] = useState((initialSearch.q ?? "").trim());

  const [targetId, setTargetId] = useState<string | null>(initialSearch.target ?? null);
  const [from, setFrom] = useState(initialSearch.from ?? "");
  const [to, setTo] = useState(initialSearch.to ?? "");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    const trimmed = query.trim();
    const timer = window.setTimeout(() => {
      setDebouncedQuery((prev) => {
        if (prev !== trimmed) {
          setOffset(0);
          setSelected(new Set());
        }
        return trimmed;
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (stripTrailingSlashes(router.state.location.pathname) !== "/recordings") return;
    const nextSearch: RecordingsSearch = {};
    const pageNum = Math.floor(offset / limit) + 1;
    if (debouncedQuery) nextSearch.q = debouncedQuery;
    if (targetId) nextSearch.target = targetId;
    if (from) nextSearch.from = from;
    if (to) nextSearch.to = to;
    if (pageNum > 1) nextSearch.page = pageNum;
    if (limit !== uiPrefs.limit) nextSearch.limit = limit;
    if (
      (initialSearch.q ?? undefined) === nextSearch.q &&
      (initialSearch.target ?? undefined) === nextSearch.target &&
      (initialSearch.from ?? undefined) === nextSearch.from &&
      (initialSearch.to ?? undefined) === nextSearch.to &&
      (initialSearch.page ?? undefined) === nextSearch.page &&
      (initialSearch.limit ?? undefined) === nextSearch.limit
    ) {
      return;
    }
    void navigate({ search: nextSearch, replace: true });
  }, [
    navigate,
    router,
    debouncedQuery,
    targetId,
    from,
    to,
    offset,
    limit,
    uiPrefs.limit,
    initialSearch.q,
    initialSearch.target,
    initialSearch.from,
    initialSearch.to,
    initialSearch.page,
    initialSearch.limit,
  ]);

  const state = useRecordingsPage({ limit, offset, targetId, q: debouncedQuery, from, to });
  const deleteProgress = useDeleteProgressMap();

  const rows = state.data?.rows ?? [];
  const pageLength = state.data?.pageLength ?? 0;
  const targets = state.data?.targets ?? [];
  const hasNextPage = state.data?.hasMore ?? pageLength === limit;

  const updateFilterAndReset = (apply: () => void) => {
    apply();
    setOffset(0);
    setSelected(new Set());
  };

  const clearFilters = () => {
    updateFilterAndReset(() => {
      setQuery("");
      setDebouncedQuery("");
      setFrom("");
      setTo("");
      setTargetId(null);
    });
  };

  const filtersActive = !!query.trim() || !!from || !!to || !!targetId;
  const visibleIds = rows.map((r) => r.recording.id);
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));

  const toggle = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  function toggleAll() {
    setSelected((prev) => {
      if (visibleIds.every((id) => prev.has(id))) return new Set();
      return new Set(visibleIds);
    });
  }

  async function removeSelected() {
    const ids = [...selected];
    if (ids.length === 0) return;
    setDeleting(true);
    const failures: string[] = [];
    const rowById = new Map(rows.map((r) => [r.recording.id, r]));

    for (let i = 0; i < ids.length; i += 4) {
      const batch = ids.slice(i, i + 4);
      const results = await Promise.allSettled(
        batch.map(async (id) => {
          await recordingsRepository.remove(id);
          recordingsRepository.forgetThumbnail(id);
        }),
      );
      results.forEach((res, idx) => {
        if (res.status === "rejected") {
          const id = batch[idx];
          const matched = rowById.get(id);
          const recLabel = matched
            ? formatRecordingTitle({
                recording: matched.recording,
                session: matched.session,
                target: matched.target,
                lang,
              })
            : id;
          failures.push(`${recLabel}: ${describeApiError(res.reason).message}`);
        }
      });
    }

    setDeleting(false);
    setConfirmOpen(false);
    setSelected(new Set());

    if (failures.length === 0) {
      toast.success(
        isAdmin
          ? `Accepted delete request for ${ids.length} recordings (202 accepted)`
          : tr("recordings.deletedToast", { n: ids.length }),
        isAdmin
          ? { description: "Backend deletes asynchronously; progress appears on each row." }
          : undefined,
      );
    } else {
      toast.error(
        tr("recordings.deleteFailedToast", { failed: failures.length, total: ids.length }),
        {
          description: failures.slice(0, 3).join(" · "),
        },
      );
    }
    state.refetch();
  }

  return (
    <>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={tr("page.recordings.deleteTitle").replace("{n}", String(selected.size))}
        description={tr("page.recordings.deleteDescription")}
        confirmLabel={tr("page.recordings.deleteConfirm")}
        destructive
        loading={deleting}
        onConfirm={() => void removeSelected()}
      />

      <Topbar
        title={tr("page.recordings.title")}
        subtitle={
          state.initialLoading
            ? tr("page.recordings.loading")
            : state.error
              ? tr("common.error")
              : isAdmin
                ? tr("recordings.subtitle")
                    .replace("{n}", String(pageLength))
                    .replace("{o}", String(offset))
                : tr("recordings.savedCount", { n: pageLength })
        }
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={state.refetch}
              disabled={state.loading}
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", state.loading && "animate-spin")}
                aria-hidden="true"
              />
              {tr("page.recordings.refresh")}
            </Button>
            <div className="flex overflow-hidden rounded-[10px] border border-border-subtle bg-surface-2/75 p-0.5">
              <button
                type="button"
                aria-pressed={view === "grid"}
                onClick={() => {
                  setView("grid");
                  saveRecordingsUiPrefs({ view: "grid" });
                }}
                aria-label={tr("recordings.gridViewAria")}
                className={cn(
                  "touch-44 grid h-8 w-8 place-items-center rounded-lg transition-colors lg:h-7 lg:w-7",
                  view === "grid"
                    ? "bg-cobalt-soft text-foreground ring-1 ring-cobalt-border"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Grid2X2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-pressed={view === "list"}
                onClick={() => {
                  setView("list");
                  saveRecordingsUiPrefs({ view: "list" });
                }}
                aria-label={tr("recordings.listViewAria")}
                className={cn(
                  "touch-44 grid h-8 w-8 place-items-center rounded-lg transition-colors lg:h-7 lg:w-7",
                  view === "list"
                    ? "bg-cobalt-soft text-foreground ring-1 ring-cobalt-border"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <List className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        }
      />

      <div className="page-container">
        <RecordingsToolbar
          query={query}
          onQueryChange={setQuery}
          targetId={targetId}
          onTargetChange={(v) => updateFilterAndReset(() => setTargetId(v))}
          targets={targets}
          from={from}
          onFromChange={(v) => updateFilterAndReset(() => setFrom(v))}
          to={to}
          onToChange={(v) => updateFilterAndReset(() => setTo(v))}
          limit={limit}
          onLimitChange={(next: RecordingsPageSize) => {
            updateFilterAndReset(() => setLimit(next));
            saveRecordingsUiPrefs({ limit: next });
          }}
          filtersActive={filtersActive}
          onClearFilters={clearFilters}
          isAdmin={isAdmin}
          showChannelFilter={isAdmin || targets.length > 1 || Boolean(targetId)}
          showLimitSelector={isAdmin || offset > 0 || hasNextPage || limit !== 24}
        />

        {rows.length > 0 ? (
          <RecordingsBulkBar
            visibleCount={visibleIds.length}
            selectedCount={selected.size}
            allSelected={allSelected}
            deleting={deleting}
            onToggleAll={toggleAll}
            onDeleteSelected={() => setConfirmOpen(true)}
            onDeselectAll={() => setSelected(new Set())}
          />
        ) : null}

        {!state.initialLoading && !state.error ? (
          <AdSlot placement="recordings_top" hidden={isAdmin} eager />
        ) : null}

        <MobileCurvedSheet className="space-y-4">
          {state.initialLoading ? (
            view === "list" ? (
              <section className="panel divide-y divide-border-subtle overflow-hidden">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="flex items-center gap-4 px-5 py-3.5">
                    <div className="sk-shimmer h-4 w-4 shrink-0 rounded" />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="sk-shimmer h-4 w-56 max-w-full rounded" />
                      <div className="sk-shimmer h-3 w-28 rounded" />
                    </div>
                    <div className="sk-shimmer hidden h-3 w-16 rounded sm:block" />
                    <div className="sk-shimmer hidden h-3 w-14 rounded sm:block" />
                  </div>
                ))}
              </section>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div
                    key={i}
                    className={`panel overflow-hidden ${i >= 2 ? "hidden sm:block" : ""} ${i >= 4 ? "sm:hidden xl:block" : ""}`}
                  >
                    <div className="sk-shimmer aspect-video w-full" />
                    <div className="space-y-2 p-4">
                      <div className="sk-shimmer h-4 w-4/5 rounded" />
                      <div className="sk-shimmer h-3 w-1/3 rounded" />
                      <div className="sk-shimmer h-3 w-2/3 rounded" />
                      <div className="sk-shimmer h-3 w-1/4 rounded" />
                    </div>
                  </div>
                ))}
              </div>
            )
          ) : state.error ? (
            <div className="panel sk-fade-in">
              <LoadError error={state.error} onRetry={state.refetch} />
            </div>
          ) : rows.length === 0 ? (
            <div className="panel sk-fade-in flex min-h-[260px] flex-col items-center justify-center space-y-3 p-14 text-center text-sm text-muted-foreground">
              <p>{filtersActive ? tr("recordings.emptyFiltered") : tr("recordings.emptyPage")}</p>
              {filtersActive ? (
                <Button type="button" size="sm" variant="outline" onClick={clearFilters}>
                  <X className="h-3.5 w-3.5" aria-hidden="true" /> {tr("recordings.clearFilters")}
                </Button>
              ) : null}
            </div>
          ) : view === "grid" ? (
            <div className="sk-fade-in grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {rows.map((row, i) => (
                <RecordingCard
                  key={row.recording.id}
                  row={row}
                  eager={i < 6}
                  highPriority={i < 2}
                  isAdmin={isAdmin}
                  selected={selected.has(row.recording.id)}
                  onToggle={toggle}
                  progress={deleteProgress[row.recording.id] ?? null}
                />
              ))}
            </div>
          ) : (
            <div className="sk-fade-in">
              <RecordingsListTable
                rows={rows}
                selected={selected}
                deleteProgress={deleteProgress}
                onToggle={toggle}
                isAdmin={isAdmin}
              />
            </div>
          )}
        </MobileCurvedSheet>

        {isAdmin || offset > 0 || hasNextPage ? (
          <RecordingsPagination
            offset={offset}
            limit={limit}
            rowCount={rows.length}
            loading={state.loading}
            hasNextPage={hasNextPage}
            onPrev={() => {
              setOffset(Math.max(0, offset - limit));
              setSelected(new Set());
              scrollToTopAccessible();
            }}
            onNext={() => {
              setOffset(offset + limit);
              setSelected(new Set());
              scrollToTopAccessible();
            }}
          />
        ) : null}

        {!state.initialLoading && rows.length > 0 ? (
          <AdSlot placement="recordings_bottom" hidden={isAdmin} />
        ) : null}
      </div>
    </>
  );
}
