import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Search,
  Star,
  Trash2,
} from "lucide-react";
import { lazyToast as toast } from "@/lib/lazy-toast";
import { Topbar } from "@/components/app-shell";
import { AdSlot } from "@/components/ads/ad-slot";
import { LiveBadge, PlatformDot, StatusPill } from "@/components/badges";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/load-error";
import { MobileCurvedSheet } from "@/components/mobile-curved-sheet";
import { TargetAvatar } from "@/components/target-avatar";
import { AddTargetDialog, BulkAddTargetDialog } from "@/components/targets/target-dialogs";
import { UploadProgressBar } from "@/components/upload-progress";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useIsLive, useUploadProgress } from "@/hooks/use-live-events";
import { describeApiError, stripTrailingSlashes } from "@/lib/api-client";
import type { TargetOut } from "@/lib/api-types";
import { fmtAgo } from "@/lib/format";
import { useT } from "@/lib/i18n";
import {
  patchTargetInCache,
  prependTargetInCache,
  removeTargetsFromCache,
} from "@/lib/live-cache-patch";
import {
  invalidateLiveQueries,
  qk,
  scheduleCalmReconcile,
  usePlatforms,
  useTargets,
} from "@/lib/queries";
import { targetsRepository } from "@/lib/repositories/targets";
import { useCurrentUser } from "@/lib/use-current-user";

type TargetsSearch = {
  q?: string;
  status?: string;
  page?: number;
};

/**
 * Danh sach target.
 *
 * Doi ten tu `targets.tsx` sang `targets.index.tsx`: file cu la route CHA cua
 * `targets.$id.tsx` nhung khong render <Outlet/>, nen trang chi tiet khong bao
 * gio hien ra. Bay gio hai trang la anh em ngang hang.
 */
export const Route = createFileRoute("/targets/")({
  validateSearch: (search: Record<string, unknown>): TargetsSearch => {
    const out: TargetsSearch = {};
    if (typeof search.q === "string" && search.q) out.q = search.q;
    if (
      typeof search.status === "string" &&
      ["all", "active", "paused", "live", "offline", "favorite"].includes(search.status) &&
      search.status !== "all"
    ) {
      out.status = search.status;
    }
    const p = Number(search.page);
    if (Number.isInteger(p) && p > 1) out.page = p;
    return out;
  },
  head: () => ({
    meta: [
      { title: "Targets — StreamKeeper" },
      { name: "description", content: "Watchlist of creators monitored for live streams." },
      { property: "og:title", content: "Targets — StreamKeeper" },
      { property: "og:description", content: "Watchlist of creators monitored for live streams." },
    ],
  }),
  component: TargetsPage,
});

// Mobile/tablet (<lg): mỗi hàng là card xếp dọc; desktop (lg:) Admin giữ đủ 6 cột kỹ thuật,
// còn User thường gọn 4 cột (Kênh / Trạng thái / Lên sóng gần nhất / Thao tác).
const ADMIN_GRID =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 lg:grid-cols-[minmax(0,3fr)_100px_120px_120px_140px_80px] lg:items-center lg:gap-4";
const USER_GRID =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 lg:grid-cols-[minmax(0,3fr)_140px_180px_100px] lg:items-center lg:gap-4";
const CELL = "col-span-2 flex items-center justify-between gap-3 lg:col-span-1 lg:block";
const LABEL = "data-label lg:hidden";
const PAGE_SIZES = [5, 10, 15, 20, 50, 100] as const;

function TargetsPage() {
  const tr = useT();
  const initialSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const {
    planTier,
    maxTargets,
    isAdmin,
    isUnlimited,
    canRecord,
    isPlanExpired,
    isTrial,
    trialDaysRemaining,
    freeCheckinEnabled,
  } = useCurrentUser();
  const gridClass = isAdmin ? ADMIN_GRID : USER_GRID;
  const [query, setQuery] = useState(initialSearch.q ?? "");
  const [debouncedQuery, setDebouncedQuery] = useState((initialSearch.q ?? "").trim());
  const [statusFilter, setStatusFilter] = useState<string>(initialSearch.status ?? "all");
  const [pageSize, setPageSize] = useState<number>(10);
  const [page, setPage] = useState(Math.max(0, (initialSearch.page ?? 1) - 1));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const targetsState = useTargets();
  const platformsState = usePlatforms();
  const refetchTargets = targetsState.refetch;

  const refreshTargetsAndQuota = useCallback(() => {
    refetchTargets();
    void queryClient.invalidateQueries({ queryKey: qk.currentUser() });
  }, [queryClient, refetchTargets]);

  const handleManualRefresh = useCallback(() => {
    setManualRefreshing(true);
    void Promise.all([
      queryClient.refetchQueries({ queryKey: qk.targets(), type: "active" }),
      queryClient.invalidateQueries({ queryKey: qk.currentUser() }),
    ]).finally(() => setManualRefreshing(false));
  }, [queryClient]);

  const handleTargetCreated = useCallback(
    (created?: TargetOut) => {
      if (created) {
        prependTargetInCache(queryClient, created);
        invalidateLiveQueries(["overview-live"]);
        return;
      }
      refreshTargetsAndQuota();
    },
    [queryClient, refreshTargetsAndQuota],
  );

  const handleTargetUpdated = useCallback(
    (updated: TargetOut) => {
      patchTargetInCache(queryClient, updated.id, updated);
    },
    [queryClient],
  );

  const handleTargetDeleted = useCallback(
    (id: string) => {
      setSelected((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      removeTargetsFromCache(queryClient, [id]);
      invalidateLiveQueries(["overview-live", "overview-storage", "overview-recordings"]);
      scheduleCalmReconcile(["recordings-list"]);
    },
    [queryClient],
  );

  useEffect(() => {
    const trimmed = query.trim();
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  const targets = useMemo(() => targetsState.data ?? [], [targetsState.data]);
  const needle = query.trim().toLowerCase();
  // Loc theo ca username, display_name va trang thai (active/paused/live/offline/favorite).
  const filtered = useMemo(() => {
    const rows = targets.filter((t) => {
      const matchText =
        !needle ||
        t.username.toLowerCase().includes(needle) ||
        (t.display_name ?? "").toLowerCase().includes(needle);
      if (!matchText) return false;

      if (statusFilter === "active") return t.status === "active";
      if (statusFilter === "paused") return t.status === "paused";
      if (statusFilter === "live") return Boolean(t.is_live);
      if (statusFilter === "offline") return !t.is_live;
      if (statusFilter === "favorite") return Boolean(t.is_favorite);
      return true;
    });
    // Favorites float to the top while preserving the existing relative order.
    return rows.sort((a, b) => Number(Boolean(b.is_favorite)) - Number(Boolean(a.is_favorite)));
  }, [needle, statusFilter, targets]);

  // GET /api/v1/targets tra ve TOAN BO watchlist (khong co limit/offset nhu
  // /recordings), nen phan trang o day la client-side tren ket qua da loc.
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, pageCount - 1);
  const from = safePage * pageSize;
  const paged = filtered.slice(from, from + pageSize);
  const visibleIds = paged.map((t) => t.id);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));

  const toggleSelect = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleAllVisible = useCallback(() => {
    setSelected((prev) => {
      if (visibleIds.every((id) => prev.has(id))) {
        const next = new Set(prev);
        for (const id of visibleIds) next.delete(id);
        return next;
      }
      const next = new Set(prev);
      for (const id of visibleIds) next.add(id);
      return next;
    });
  }, [visibleIds]);

  async function removeSelectedTargets() {
    const ids = [...selected];
    if (ids.length === 0) return;
    setBulkDeleting(true);
    try {
      const result = await targetsRepository.bulkRemove(ids);
      const count = result.deleted_count ?? ids.length;
      if (isAdmin) {
        toast.success(tr("targets.bulkDeletedToast", { n: count }), {
          description: tr("target.deletedToastDesc")
            .replace("{sessions}", String(result.stopped_sessions?.length ?? 0))
            .replace("{recordings}", String(result.deleting_recordings?.length ?? 0)),
        });
      } else {
        toast.success(tr("targets.bulkDeletedToast", { n: count }));
      }
      setBulkConfirmOpen(false);
      setSelected(new Set());
      removeTargetsFromCache(queryClient, ids);
      invalidateLiveQueries(["overview-live", "overview-storage", "overview-recordings"]);
      scheduleCalmReconcile(["recordings-list"]);
    } catch (err) {
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
    } finally {
      setBulkDeleting(false);
    }
  }

  useEffect(() => {
    if (stripTrailingSlashes(router.state.location.pathname) !== "/targets") return;
    const nextSearch: TargetsSearch = {};
    if (debouncedQuery) nextSearch.q = debouncedQuery;
    if (statusFilter !== "all") nextSearch.status = statusFilter;
    if (safePage > 0) nextSearch.page = safePage + 1;
    if (
      (initialSearch.q ?? undefined) === nextSearch.q &&
      (initialSearch.status ?? undefined) === nextSearch.status &&
      (initialSearch.page ?? undefined) === nextSearch.page
    ) {
      return;
    }
    void navigate({ search: nextSearch, replace: true, resetScroll: false });
  }, [
    navigate,
    router,
    debouncedQuery,
    statusFilter,
    safePage,
    initialSearch.q,
    initialSearch.status,
    initialSearch.page,
  ]);

  const planExpired = !canRecord || isPlanExpired || planTier === "expired";
  const atQuotaLimit = planExpired || (!isUnlimited && targets.length >= maxTargets);
  const liveCount = targets.filter((t) => t.is_live).length;
  const showFilters = isAdmin || targets.length > 2 || Boolean(query) || statusFilter !== "all";
  const showPageSize = isAdmin || filtered.length > 10;
  const planDisplayName =
    planTier === "studio"
      ? "Studio"
      : planTier === "pro"
        ? "Pro"
        : planTier === "unlimited"
          ? tr("plan.unlimited")
          : planExpired
            ? tr("shell.planExpiredShort")
            : isTrial && trialDaysRemaining
              ? freeCheckinEnabled
                ? tr("checkin.planBadgeDays", { days: trialDaysRemaining })
                : tr("shell.planTrialDays", { days: trialDaysRemaining })
              : freeCheckinEnabled
                ? tr("checkin.planBadgeFree")
                : tr("shell.planTrial7d");
  const subtitle = targetsState.initialLoading
    ? isAdmin
      ? "Loading targets…"
      : tr("targets.loadingChannels")
    : targetsState.error
      ? isAdmin
        ? "Could not load targets"
        : tr("targets.loadChannelsError")
      : isAdmin
        ? tr("targets.subtitlePage")
            .replace("{total}", String(targets.length))
            .replace("{live}", String(liveCount))
            .replace("{p}", String(safePage + 1))
            .replace("{pages}", String(pageCount))
        : liveCount > 0
          ? tr("targets.channelsSubtitleLive", { total: targets.length, live: liveCount })
          : tr("targets.channelsSubtitle", { total: targets.length });

  return (
    <>
      <ConfirmDialog
        open={bulkConfirmOpen}
        onOpenChange={setBulkConfirmOpen}
        title={tr("targets.bulkDeleteTitle", { n: selected.size })}
        description={tr("page.target.deleteDescription")}
        confirmLabel={tr("targets.bulkDeleteConfirm", { n: selected.size })}
        destructive
        loading={bulkDeleting}
        onConfirm={() => void removeSelectedTargets()}
      />

      <Topbar
        title={isAdmin ? tr("page.targets.title") : tr("targets.channelsTitle")}
        subtitle={subtitle}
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
                className={`h-3.5 w-3.5 ${manualRefreshing ? "animate-spin" : ""}`}
                aria-hidden="true"
              />{" "}
              {tr("common.refresh")}
            </Button>
            {isAdmin || isUnlimited || (canRecord && maxTargets > 2) ? (
              <BulkAddTargetDialog
                platforms={platformsState.data ?? []}
                onCreated={refreshTargetsAndQuota}
                planTier={planTier}
                maxTargets={maxTargets}
                targetsCount={targets.length}
              />
            ) : null}
            <AddTargetDialog
              platforms={platformsState.data ?? []}
              onCreated={handleTargetCreated}
              planTier={planTier}
              maxTargets={maxTargets}
              targetsCount={targets.length}
            />
          </div>
        }
      />

      <div className="page-container">
        <div className="flex flex-wrap items-center gap-3">
          {showFilters ? (
            <>
              <div className="relative w-full sm:min-w-[200px] sm:max-w-sm sm:flex-1">
                <Search
                  className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  name="q"
                  autoComplete="off"
                  spellCheck={false}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setPage(0);
                  }}
                  placeholder={tr("page.targets.filterPlaceholder")}
                  aria-label={tr("page.targets.filterPlaceholder")}
                  className="bg-input-bg ps-9 font-mono"
                />
              </div>
              <div className="flex min-w-0 flex-1 items-center gap-2 sm:w-auto sm:flex-none">
                <Select
                  value={statusFilter}
                  onValueChange={(v) => {
                    setStatusFilter(v);
                    setPage(0);
                  }}
                >
                  <SelectTrigger
                    aria-label={tr("page.targets.statusFilter")}
                    className="w-full bg-input-bg sm:min-w-[155px]"
                  >
                    <SelectValue placeholder={tr("page.targets.statusFilter")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{tr("page.targets.filterAll")}</SelectItem>
                    <SelectItem value="favorite">{tr("page.targets.filterFavorite")}</SelectItem>
                    <SelectItem value="active">{tr("page.targets.filterActive")}</SelectItem>
                    <SelectItem value="paused">{tr("page.targets.filterPaused")}</SelectItem>
                    <SelectItem value="live">{tr("page.targets.filterLive")}</SelectItem>
                    <SelectItem value="offline">{tr("page.targets.filterOffline")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </>
          ) : null}
          {showPageSize ? (
            <div className="flex shrink-0 items-center gap-2">
              <span className="data-label">{tr("page.targets.page")}</span>
              <Select
                value={String(pageSize)}
                onValueChange={(v) => {
                  setPageSize(Number(v));
                  setPage(0);
                }}
              >
                <SelectTrigger
                  aria-label={tr("page.targets.page")}
                  className="w-[88px] bg-input-bg"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PAGE_SIZES.map((n) => (
                    <SelectItem key={n} value={String(n)}>
                      {n}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <div
            className={`inline-flex h-11 w-full shrink-0 items-center justify-between gap-1.5 whitespace-nowrap rounded-[10px] border px-3 text-xs sm:ms-auto sm:w-auto sm:justify-start lg:h-9 ${
              isAdmin ? "font-mono " : ""
            }${
              atQuotaLimit
                ? "border-warn/40 bg-warn/12 text-warn"
                : "border-cobalt-border bg-cobalt-soft text-cobalt-text"
            }`}
          >
            <span
              className={
                isAdmin
                  ? "font-semibold uppercase text-foreground"
                  : "font-semibold text-foreground"
              }
            >
              {isAdmin ? planTier : planDisplayName}
            </span>
            <span>·</span>
            <span className="tabular-nums">
              <bdi dir="ltr">
                {targets.length} / {isUnlimited ? "∞" : maxTargets}
              </bdi>{" "}
              {isAdmin ? "targets" : tr("userMenu.channelsUnit")}
            </span>
          </div>
        </div>

        {!targetsState.initialLoading && !targetsState.error && paged.length > 0 ? (
          <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2 lg:min-h-9">
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground lg:min-h-9">
              <Checkbox
                checked={allVisibleSelected}
                onCheckedChange={toggleAllVisible}
                disabled={visibleIds.length === 0}
              />
              {tr("recordings.selectAll").replace("{n}", String(visibleIds.length))}
            </label>
            {selected.size > 0 ? (
              <>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {tr("recordings.selected").replace("{n}", String(selected.size))}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="border-destructive/40 text-destructive hover:bg-destructive/10"
                  onClick={() => setBulkConfirmOpen(true)}
                  disabled={bulkDeleting}
                >
                  {bulkDeleting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {tr("targets.deleteSelectedBtn", { n: selected.size })}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setSelected(new Set())}
                >
                  {tr("recordings.deselect")}
                </Button>
              </>
            ) : null}
          </div>
        ) : null}

        <MobileCurvedSheet className="space-y-4">
          <section className="panel min-h-[168px] overflow-hidden">
            {/* Hàng tiêu đề cột chỉ hiện ở desktop; dưới lg nhãn nằm trong từng card. */}
            {isAdmin ? (
              <div
                className={`${gridClass} hidden border-b border-border-subtle bg-surface-2/75 px-5 py-3 data-label lg:grid`}
              >
                <span>target</span>
                <span>status</span>
                <span>quality</span>
                <span>interval</span>
                <span>last checked</span>
                <span className="text-end">actions</span>
              </div>
            ) : (
              <div
                className={`${gridClass} hidden border-b border-border-subtle bg-surface-2/75 px-5 py-3 data-label lg:grid`}
              >
                <span>{tr("targets.colChannel")}</span>
                <span>{tr("targets.colStatus")}</span>
                <span>{tr("targets.colLastLive")}</span>
                <span className="text-end">{tr("targets.colActions")}</span>
              </div>
            )}

            {targetsState.initialLoading ? (
              <TargetRowsSkeleton isAdmin={isAdmin} gridClass={gridClass} />
            ) : targetsState.error ? (
              <LoadError error={targetsState.error} onRetry={targetsState.refetch} />
            ) : filtered.length === 0 ? (
              <div className="p-14 text-center text-sm text-muted-foreground">
                {targets.length === 0
                  ? tr("page.targets.empty")
                  : tr("page.targets.emptyFiltered").replace("{q}", query)}
              </div>
            ) : (
              <div className="divide-y divide-border-subtle">
                {paged.map((t, idx) => (
                  <TargetRow
                    key={t.id}
                    target={t}
                    isAdmin={isAdmin}
                    gridClass={gridClass}
                    selected={selected.has(t.id)}
                    onToggleSelect={toggleSelect}
                    deferRender={idx >= 8}
                    onUpdated={handleTargetUpdated}
                    onDeleted={handleTargetDeleted}
                  />
                ))}
              </div>
            )}
          </section>
        </MobileCurvedSheet>

        {/* Phan trang client-side: dong bo cach hien thi voi trang /recordings. */}
        {!targetsState.initialLoading &&
        !targetsState.error &&
        filtered.length > 0 &&
        (isAdmin || pageCount > 1) ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {tr("page.targets.pageLabel")
                .replace("{from}", String(from + 1))
                .replace("{to}", String(from + paged.length))
                .replace("{total}", String(filtered.length))}
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={safePage === 0}
                onClick={() => setPage(safePage - 1)}
              >
                <ChevronLeft className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />{" "}
                {tr("common.previous")}
              </Button>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                <bdi dir="ltr">
                  {safePage + 1}/{pageCount}
                </bdi>
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={safePage >= pageCount - 1}
                onClick={() => setPage(safePage + 1)}
              >
                {tr("common.next")}{" "}
                <ChevronRight className="rtl-flip h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          </div>
        ) : null}
        {!targetsState.initialLoading && !targetsState.error ? (
          <AdSlot placement="targets_bottom" hidden={isAdmin} eager />
        ) : null}
      </div>
    </>
  );
}

const TargetRow = memo(function TargetRow({
  target,
  isAdmin,
  gridClass,
  selected,
  onToggleSelect,
  deferRender = false,
  onUpdated,
  onDeleted,
}: {
  target: TargetOut;
  isAdmin: boolean;
  gridClass: string;
  selected: boolean;
  onToggleSelect: (id: string) => void;
  deferRender?: boolean;
  onUpdated: (updated: TargetOut) => void;
  onDeleted: (id: string) => void;
}) {
  const tr = useT();
  const queryClient = useQueryClient();
  const live = useIsLive(target);
  const upload = useUploadProgress(target.id);
  const [busy, setBusy] = useState<"toggle" | "delete" | "favorite" | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const paused = target.status === "paused";
  const isError = target.status === "error";
  const favorite = Boolean(target.is_favorite);

  async function toggleFavorite() {
    const nextFavorite = !favorite;
    setBusy("favorite");
    setError(null);
    patchTargetInCache(queryClient, target.id, { is_favorite: nextFavorite });
    try {
      const updated = await targetsRepository.update(target.id, { is_favorite: nextFavorite });
      onUpdated(updated);
    } catch (err) {
      patchTargetInCache(queryClient, target.id, { is_favorite: favorite });
      setError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
    } finally {
      setBusy(null);
    }
  }

  async function toggleEnabled() {
    const nextEnabled = paused || isError;
    const prevStatus = target.status;
    setBusy("toggle");
    setError(null);
    patchTargetInCache(queryClient, target.id, {
      status: nextEnabled ? "active" : "paused",
    });
    try {
      const updated = await targetsRepository.update(target.id, { enabled: nextEnabled });
      onUpdated(updated);
    } catch (err) {
      patchTargetInCache(queryClient, target.id, { status: prevStatus });
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("delete");
    setError(null);
    try {
      const result = await targetsRepository.remove(target.id);
      if (isAdmin) {
        toast.success(tr("target.deletedToast").replace("{username}", target.username), {
          description: tr("target.deletedToastDesc")
            .replace("{sessions}", String(result.stopped_sessions?.length ?? 0))
            .replace("{recordings}", String(result.deleting_recordings?.length ?? 0)),
        });
      } else {
        toast.success(tr("targets.removedChannelToast", { username: target.username }));
      }
      setConfirmOpen(false);
      onDeleted(target.id);
    } catch (err) {
      setError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
      setBusy(null);
    }
  }

  return (
    <div
      style={
        deferRender ? { contentVisibility: "auto", containIntrinsicSize: "auto 64px" } : undefined
      }
      className={`px-5 py-3 transition-colors hover:bg-surface-2/40 ${selected ? "bg-cobalt-soft/45" : ""}`}
    >
      <div className={gridClass}>
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title={
            isAdmin
              ? tr("page.target.deleteTitle").replace("{username}", target.username)
              : tr("targets.removeChannelTitle", { username: target.username })
          }
          description={tr("page.target.deleteDescription")}
          confirmLabel={
            isAdmin ? tr("page.target.deleteConfirm") : tr("targets.removeChannelConfirm")
          }
          destructive
          loading={busy === "delete"}
          onConfirm={() => void remove()}
        />
        <div className="flex min-w-0 items-center gap-3">
          <Checkbox
            checked={selected}
            onCheckedChange={() => onToggleSelect(target.id)}
            aria-label={tr("targets.selectItemAria", { username: target.username })}
            className="shrink-0"
          />
          {/* TargetOut nay da co avatar_url / display_name (backend lay tu adapter
            discovery khi tao target), nen dung anh that thay vi monogram. */}
          <TargetAvatar
            username={target.username}
            displayName={target.display_name}
            avatarUrl={target.avatar_url}
            live={live}
            size={36}
          />
          <div className="min-w-0">
            <Link
              to="/targets/$id"
              params={{ id: target.id }}
              className="block truncate text-sm font-medium hover:text-primary"
            >
              {target.display_name ? (
                <>
                  {target.display_name}{" "}
                  <span dir="ltr" className="font-mono text-[11px] text-muted-foreground">
                    @{target.username}
                  </span>
                </>
              ) : (
                <span dir="ltr">@{target.username}</span>
              )}
            </Link>
            <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
              <PlatformDot platform={target.platform} />
              <LiveBadge live={live} friendly={!isAdmin} />
            </div>
            {error ? (
              <div role="alert" className="mt-1 text-[11px] text-destructive">
                {describeApiError(error).message}
              </div>
            ) : null}
          </div>
        </div>

        <div className={CELL}>
          <span className={LABEL}>{isAdmin ? "status" : tr("targets.colStatus")}</span>
          <StatusPill status={target.status} friendly={!isAdmin} />
        </div>
        {isAdmin ? (
          <>
            <div className={CELL}>
              <span className={LABEL}>quality</span>
              <span className="font-mono text-xs text-muted-foreground">{target.quality_pref}</span>
            </div>
            <div className={CELL}>
              <span className={LABEL}>interval</span>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {target.check_interval_seconds}s
              </span>
            </div>
            <div className={CELL}>
              <span className={LABEL}>last checked</span>
              <span className="truncate font-mono text-xs text-muted-foreground">
                {target.last_checked_at ? fmtAgo(target.last_checked_at) : "—"}
              </span>
            </div>
          </>
        ) : (
          <div className={CELL}>
            <span className={LABEL}>{tr("targets.colLastLive")}</span>
            <span className="truncate font-mono text-xs text-muted-foreground">
              {target.last_live_at ? fmtAgo(target.last_live_at) : tr("targets.notLiveYet")}
            </span>
          </div>
        )}

        <div className="mt-1 flex items-center justify-end gap-1.5 max-lg:col-start-2 max-lg:row-start-1 lg:mt-0">
          <Button
            type="button"
            variant="outline"
            size="iconSm"
            onClick={() => void toggleFavorite()}
            disabled={busy !== null}
            aria-label={
              favorite
                ? tr("targets.favoriteRemoveAria", { username: target.username })
                : tr("targets.favoriteAddAria", { username: target.username })
            }
            aria-pressed={favorite}
            title={
              favorite
                ? tr("targets.favoriteRemoveAria", { username: target.username })
                : tr("targets.favoriteAddAria", { username: target.username })
            }
            className={`touch-expand ${
              favorite ? "border-warn/40 bg-warn/12 text-warn" : "text-muted-foreground"
            }`}
          >
            {busy === "favorite" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Star
                className="h-3.5 w-3.5"
                fill={favorite ? "currentColor" : "none"}
                aria-hidden="true"
              />
            )}
          </Button>
          {/* PATCH /targets/{id} with {enabled} is the only documented pause/resume.
            The old "Force check" button had no endpoint behind it and is gone. */}
          <Button
            type="button"
            variant="outline"
            size="iconSm"
            onClick={toggleEnabled}
            disabled={busy !== null}
            aria-label={
              paused
                ? tr("targets.resumeAria", { username: target.username })
                : isError
                  ? tr("targets.retryAria", { username: target.username })
                  : tr("targets.pauseAria", { username: target.username })
            }
            title={
              paused
                ? tr("common.resume")
                : isError
                  ? isAdmin
                    ? "Retry target"
                    : tr("targets.retryMonitoring")
                  : tr("common.pause")
            }
            className="touch-expand text-muted-foreground"
          >
            {busy === "toggle" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : paused ? (
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
            ) : isError ? (
              <RefreshCw className="h-3.5 w-3.5 text-warn" aria-hidden="true" />
            ) : (
              <Pause className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="iconSm"
            onClick={() => setConfirmOpen(true)}
            disabled={busy !== null}
            aria-label={tr("targets.deleteAria", { username: target.username })}
            className="touch-expand text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
          >
            {busy === "delete" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </Button>
        </div>
      </div>

      {/* Sau khi bam Stop, backend phat SSE `session.upload_progress`; truoc day
          FE khong ve gi nen man hinh nhu bi treo. */}
      {upload ? <UploadProgressBar progress={upload} className="mt-3" /> : null}
    </div>
  );
});

function TargetRowsSkeleton({ isAdmin, gridClass }: { isAdmin: boolean; gridClass: string }) {
  return (
    <div className="divide-y divide-border">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className={`${gridClass} ${i >= 3 ? "hidden lg:grid" : ""} px-5 py-3`}>
          <div className="flex items-center gap-3">
            <div className="sk-shimmer h-9 w-9 shrink-0 rounded-full bg-surface-2" />
            <div className="sk-shimmer h-4 w-40 rounded bg-surface-2" />
          </div>
          <div className="sk-shimmer h-4 w-16 rounded bg-surface-2" />
          {isAdmin ? (
            <>
              <div className="sk-shimmer h-4 w-14 rounded bg-surface-2" />
              <div className="sk-shimmer h-4 w-12 rounded bg-surface-2" />
            </>
          ) : null}
          <div className="sk-shimmer h-4 w-20 rounded bg-surface-2" />
          <div className="sk-shimmer ms-auto h-7 w-16 rounded bg-surface-2" />
        </div>
      ))}
    </div>
  );
}
