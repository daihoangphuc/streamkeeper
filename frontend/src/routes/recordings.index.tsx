import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { Grid2X2, List, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { SegmentedControl } from "@/components/ui/segmented-control";
import { describeApiError, stripTrailingSlashes } from "@/lib/api-client";
import type { SessionOut, TargetOut } from "@/lib/api-types";
import { useT } from "@/lib/i18n";
import {
  patchRecordingInCache,
  removeRecordingsFromCache,
  type RecordingsPageRawData,
} from "@/lib/live-cache-patch";
import { computeTotalPages } from "@/lib/pagination";
import {
  loadRecordingsUiPrefs,
  RECORDINGS_PAGE_SIZES,
  type RecordingsPageSize,
  saveRecordingsUiPrefs,
} from "@/lib/player-prefs";
import {
  getGlobalQueryClient,
  invalidateLiveQueries,
  qk,
  scheduleCalmReconcile,
} from "@/lib/queries";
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
  const behavior: ScrollBehavior = reduced ? "auto" : "smooth";
  const main = document.getElementById("main-content");
  if (main && main.scrollTop > 0) {
    main.scrollTo({ top: 0, behavior });
  }
  window.scrollTo({ top: 0, behavior });
}

const SESSION_CACHE_MAX = 500;
const EMPTY_TARGETS: TargetOut[] = [];
const EMPTY_ROWS: JoinedRecording[] = [];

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

  const query = useQuery<RecordingsPageRawData>({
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

      const sessionsById: Record<string, SessionOut> = {};
      for (const recording of recordings) {
        const cached = sessionCache.get(recording.session_id);
        if (cached) {
          sessionsById[recording.session_id] = cached;
        }
      }

      return {
        recordings,
        sessionsById,
        targets,
        pageLength: recordings.length,
        hasMore: page.hasMore,
        total: page.total,
      };
    },
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  // Stabilize JoinedRecording identities per recording ID so when a single
  // recording is patched/removed in cache, every untouched RecordingCard /
  // RecordingsListRow keeps its exact `row` reference and skips re-rendering.
  const prevRowsByIdRef = useRef<Map<string, JoinedRecording>>(new Map());
  const rows = useMemo<JoinedRecording[]>(() => {
    const raw = query.data;
    if (!raw || raw.recordings.length === 0) {
      prevRowsByIdRef.current = new Map();
      return EMPTY_ROWS;
    }
    const targetById = new Map(raw.targets.map((t) => [t.id, t]));
    const prevMap = prevRowsByIdRef.current;
    const nextMap = new Map<string, JoinedRecording>();

    const joined = raw.recordings.map((recording) => {
      const cachedSession = raw.sessionsById[recording.session_id] ?? null;
      const resolvedTargetId = recording.target_id ?? cachedSession?.target_id ?? null;
      const target = resolvedTargetId ? (targetById.get(resolvedTargetId) ?? null) : null;
      const prev = prevMap.get(recording.id);
      if (
        prev &&
        prev.recording === recording &&
        prev.target === target &&
        (cachedSession
          ? prev.session === cachedSession
          : prev.session !== null || !recording.target_id)
      ) {
        nextMap.set(recording.id, prev);
        return prev;
      }
      const session =
        cachedSession ??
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
      const entry: JoinedRecording = { recording, session, target };
      nextMap.set(recording.id, entry);
      return entry;
    });

    prevRowsByIdRef.current = nextMap;
    return joined;
  }, [query.data]);

  const rawRefetch = query.refetch;
  const refetch = useCallback(() => rawRefetch(), [rawRefetch]);

  return useMemo(
    () => ({
      rows,
      pageLength: query.data?.pageLength ?? 0,
      targets: query.data?.targets ?? EMPTY_TARGETS,
      hasMore: query.data?.hasMore ?? null,
      total: query.data?.total ?? null,
      error: query.error ?? null,
      loading: query.isFetching,
      isPlaceholderData: query.isPlaceholderData,
      initialLoading: query.isPending && query.data === undefined,
      refetch,
    }),
    [
      rows,
      query.data,
      query.error,
      query.isFetching,
      query.isPlaceholderData,
      query.isPending,
      refetch,
    ],
  );
}

function RecordingsPage() {
  const tr = useT();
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
  const [manualRefreshing, setManualRefreshing] = useState(false);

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
    void navigate({ search: nextSearch, replace: true, resetScroll: false });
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

  const rows = state.rows;
  const pageLength = state.pageLength;
  const targets = state.targets;
  const totalCount = state.total;
  const hasNextPage = state.hasMore ?? pageLength === limit;

  // If the URL requested a page past the end (or deletions emptied the last
  // page), snap cleanly back to the last existing page.
  useEffect(() => {
    if (state.isPlaceholderData || totalCount === null || rows.length > 0 || offset <= 0) {
      return;
    }
    const maxPages = computeTotalPages(totalCount, limit) ?? 1;
    const clampedOffset = Math.max(0, (maxPages - 1) * limit);
    if (clampedOffset !== offset) {
      setOffset(clampedOffset);
      setSelected(new Set());
    }
  }, [state.isPlaceholderData, totalCount, rows.length, offset, limit]);

  // When filtering by an archived target (e.g. from Overview → Storage by target),
  // it isn't in the active targets dropdown; derive a clean @username label from the loaded row.
  const missingTargetLabel = useMemo(() => {
    if (!targetId || targets.some((t) => t.id === targetId)) return null;
    const sample = rows[0];
    if (sample?.target?.username) return `@${sample.target.username}`;
    const key = sample?.recording.storage_key ?? "";
    const parts = key.split("/");
    if (parts.length >= 3 && parts[1] && !/^[0-9a-f-]{32,}$/i.test(parts[1])) {
      return `@${parts[1]}`;
    }
    return `#${targetId.slice(0, 8)}`;
  }, [targetId, targets, rows]);

  const handleTargetChange = useCallback((v: string | null) => {
    setTargetId(v);
    setOffset(0);
    setSelected(new Set());
  }, []);

  const handleFromChange = useCallback((v: string) => {
    setFrom(v);
    setOffset(0);
    setSelected(new Set());
  }, []);

  const handleToChange = useCallback((v: string) => {
    setTo(v);
    setOffset(0);
    setSelected(new Set());
  }, []);

  const handleLimitChange = useCallback((next: RecordingsPageSize) => {
    setLimit(next);
    setOffset(0);
    setSelected(new Set());
    saveRecordingsUiPrefs({ limit: next });
  }, []);

  const clearFilters = useCallback(() => {
    setQuery("");
    setDebouncedQuery("");
    setFrom("");
    setTo("");
    setTargetId(null);
    setOffset(0);
    setSelected(new Set());
  }, []);

  const handleManualRefresh = useCallback(() => {
    setManualRefreshing(true);
    void state.refetch().finally(() => setManualRefreshing(false));
  }, [state]);

  const filtersActive = !!query.trim() || !!from || !!to || !!targetId;
  const visibleIds = useMemo(() => rows.map((r) => r.recording.id), [rows]);
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));

  const toggle = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setSelected((prev) => {
      if (visibleIds.every((id) => prev.has(id))) return new Set();
      return new Set(visibleIds);
    });
  }, [visibleIds]);

  const handleOpenConfirm = useCallback(() => setConfirmOpen(true), []);
  const handleDeselectAll = useCallback(() => setSelected(new Set()), []);

  const handlePrev = useCallback(() => {
    setOffset((prev) => Math.max(0, prev - limit));
    setSelected(new Set());
    scrollToTopAccessible();
  }, [limit]);

  const handleNext = useCallback(() => {
    setOffset((prev) => prev + limit);
    setSelected(new Set());
    scrollToTopAccessible();
  }, [limit]);

  const handlePageChange = useCallback(
    (nextPage: number) => {
      setOffset(Math.max(0, nextPage - 1) * limit);
      setSelected(new Set());
      scrollToTopAccessible();
    },
    [limit],
  );

  async function removeSelected() {
    const ids = [...selected];
    if (ids.length === 0) return;
    setDeleting(true);
    try {
      const res = await recordingsRepository.bulkRemove(ids);
      const accepted = res.accepted_count ?? ids.length;
      const qc = getGlobalQueryClient();
      if (isAdmin) {
        for (const id of ids) {
          patchRecordingInCache(qc, id, { state: "deleting" });
        }
        invalidateLiveQueries(["overview-recordings", "overview-storage"]);
        scheduleCalmReconcile(["recordings-list"], 1800);
      } else {
        removeRecordingsFromCache(qc, ids);
        invalidateLiveQueries(["overview-recordings", "overview-storage"]);
        scheduleCalmReconcile(["recordings-list"], 1500);
      }
      setConfirmOpen(false);
      setSelected(new Set());
      toast.success(
        isAdmin
          ? `Accepted bulk delete for ${accepted} recordings (202 accepted)`
          : tr("recordings.deletedToast", { n: accepted }),
        isAdmin
          ? {
              description: `Queued ${res.queued_delete_count ?? 0} for storage cleanup · unlinked ${res.unlinked_count ?? 0}.`,
            }
          : undefined,
      );
    } catch (err) {
      const info = describeApiError(err);
      toast.error(tr("recordings.deleteFailedToast", { failed: ids.length, total: ids.length }), {
        description: info.message,
      });
    } finally {
      setDeleting(false);
    }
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
                ? `${tr("recordings.subtitle")
                    .replace("{n}", String(pageLength))
                    .replace(
                      "{o}",
                      String(offset),
                    )}${totalCount !== null ? ` · ${totalCount.toLocaleString()} total` : ""}`
                : tr("recordings.savedCount", { n: totalCount ?? pageLength })
        }
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleManualRefresh}
              disabled={manualRefreshing}
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", manualRefreshing && "animate-spin")}
                aria-hidden="true"
              />
              {tr("page.recordings.refresh")}
            </Button>
            <SegmentedControl
              ariaLabel={`${tr("recordings.gridViewAria")} / ${tr("recordings.listViewAria")}`}
              value={view}
              onChange={(next) => {
                setView(next);
                saveRecordingsUiPrefs({ view: next });
              }}
              options={[
                {
                  value: "grid",
                  label: tr("recordings.gridViewAria"),
                  iconOnly: true,
                  icon: <Grid2X2 className="h-4 w-4" aria-hidden="true" />,
                },
                {
                  value: "list",
                  label: tr("recordings.listViewAria"),
                  iconOnly: true,
                  icon: <List className="h-4 w-4" aria-hidden="true" />,
                },
              ]}
            />
          </div>
        }
      />

      <div className="page-container">
        <RecordingsToolbar
          query={query}
          onQueryChange={setQuery}
          targetId={targetId}
          onTargetChange={handleTargetChange}
          targets={targets}
          from={from}
          onFromChange={handleFromChange}
          to={to}
          onToChange={handleToChange}
          limit={limit}
          onLimitChange={handleLimitChange}
          filtersActive={filtersActive}
          onClearFilters={clearFilters}
          isAdmin={isAdmin}
          showChannelFilter={isAdmin || targets.length > 1 || Boolean(targetId)}
          showLimitSelector={isAdmin || offset > 0 || hasNextPage || limit !== 24}
          missingTargetLabel={missingTargetLabel}
        />

        {rows.length > 0 ? (
          <RecordingsBulkBar
            visibleCount={visibleIds.length}
            selectedCount={selected.size}
            allSelected={allSelected}
            deleting={deleting}
            onToggleAll={toggleAll}
            onDeleteSelected={handleOpenConfirm}
            onDeselectAll={handleDeselectAll}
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
            <div className="panel">
              <LoadError error={state.error} onRetry={handleManualRefresh} />
            </div>
          ) : rows.length === 0 ? (
            <div className="panel flex min-h-[260px] flex-col items-center justify-center space-y-3 p-14 text-center text-sm text-muted-foreground">
              <p>{filtersActive ? tr("recordings.emptyFiltered") : tr("recordings.emptyPage")}</p>
              {filtersActive ? (
                <Button type="button" size="sm" variant="outline" onClick={clearFilters}>
                  <X className="h-3.5 w-3.5" aria-hidden="true" /> {tr("recordings.clearFilters")}
                </Button>
              ) : null}
            </div>
          ) : view === "grid" ? (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {rows.map((row, i) => (
                <RecordingCard
                  key={row.recording.id}
                  row={row}
                  eager={i < 6}
                  highPriority={i < 2}
                  isAdmin={isAdmin}
                  selected={selected.has(row.recording.id)}
                  onToggle={toggle}
                />
              ))}
            </div>
          ) : (
            <RecordingsListTable
              rows={rows}
              selected={selected}
              onToggle={toggle}
              isAdmin={isAdmin}
            />
          )}
        </MobileCurvedSheet>

        {isAdmin || offset > 0 || hasNextPage || (totalCount !== null && totalCount > limit) ? (
          <RecordingsPagination
            offset={offset}
            limit={limit}
            rowCount={rows.length}
            total={totalCount}
            loading={state.isPlaceholderData}
            hasNextPage={hasNextPage}
            onPrev={handlePrev}
            onNext={handleNext}
            onPageChange={handlePageChange}
          />
        ) : null}

        {!state.initialLoading && rows.length > 0 ? (
          <AdSlot placement="recordings_bottom" hidden={isAdmin} />
        ) : null}
      </div>
    </>
  );
}
