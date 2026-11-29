import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Grid2X2,
  List,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Topbar } from "@/components/app-shell";
import { PlatformDot } from "@/components/badges";
import { LoadError } from "@/components/load-error";
import { type JoinedRecording, RecordingCard } from "@/components/recordings/recording-card";
import { cancelPlaybackPrefetch, schedulePlaybackPrefetch } from "@/lib/playback-prefetch";
import {
  loadRecordingsUiPrefs,
  RECORDINGS_PAGE_SIZES,
  type RecordingsPageSize,
  saveRecordingsUiPrefs,
} from "@/lib/player-prefs";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DeleteProgressBar } from "@/components/upload-progress";
import { useDeleteProgressMap } from "@/hooks/use-live-events";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { describeApiError } from "@/lib/api-client";
import type { SessionOut, TargetOut } from "@/lib/api-types";
import { recordingsRepository, sessionsRepository, targetsRepository } from "@/lib/repositories";
import { getGlobalQueryClient, qk } from "@/lib/queries";
import { registerCachePurger } from "@/lib/query-client";
import { indexBy, storageKeyLabel } from "@/lib/recording-display";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useT } from "@/lib/i18n";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";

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
  head: () => ({
    meta: [
      { title: "Recordings — StreamKeeper" },
      { name: "description", content: "Archive of captured live sessions." },
      { property: "og:title", content: "Recordings — StreamKeeper" },
      { property: "og:description", content: "Archive of captured live sessions." },
    ],
  }),
  component: Recordings,
});

const LIST_GRID =
  "grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 lg:grid-cols-[28px_minmax(0,3fr)_120px_110px_110px_120px] lg:items-center lg:gap-4";
// Dưới lg mỗi hàng là card xếp dọc: storage_key + target ở hàng đầu, 4 trường còn
// lại xếp lưới 2 cột dạng "nhãn: giá trị". Đủ 6 cột như bản desktop, không ẩn gì.
const LIST_CELL =
  "col-start-2 flex items-center justify-between gap-3 lg:col-start-auto lg:block lg:min-w-0";
const LIST_LABEL = "data-label lg:hidden";
const ALL = "__all__";

type Joined = JoinedRecording;

import { keepPreviousData, useQuery } from "@tanstack/react-query";

const _sessionCache = new Map<string, SessionOut>();
// Trần FIFO: cache này chỉ tồn tại để join recordings -> target khi phân trang.
// Không giới hạn thì nó lớn dần theo mọi session id từng thấy trong đời tab.
const _SESSION_CACHE_MAX = 500;

function cacheSession(s: SessionOut) {
  if (!_sessionCache.has(s.id) && _sessionCache.size >= _SESSION_CACHE_MAX) {
    const oldest = _sessionCache.keys().next().value;
    if (oldest !== undefined) _sessionCache.delete(oldest);
  }
  _sessionCache.set(s.id, s);
}
let _cachedTargets: TargetOut[] | null = null;
let _cachedTargetsAt = 0;

registerCachePurger(() => {
  _sessionCache.clear();
  _cachedTargets = null;
  _cachedTargetsAt = 0;
});

/**
 * GET /api/v1/recordings tra ve mang tho, khong kem target, nen trang tu join
 * recordings -> sessions -> targets qua cac repository.
 *
 * Tối ưu hóa:
 * - Cache targets 60s và cache sessions đã lấy để phân trang tức thì.
 * - keepPreviousData để chuyển trang êm ái, không giật màn hình (zero layout shift).
 */
function useRecordingsPage(params: {
  limit: number;
  offset: number;
  targetId: string | null;
  q: string;
  from: string;
  to: string;
}) {
  const key = [
    "recordings-page",
    params.limit,
    params.offset,
    params.targetId ?? null,
    params.q.trim().toLowerCase(),
    params.from,
    params.to,
  ];

  const query = useQuery<{
    rows: Joined[];
    pageLength: number;
    targets: TargetOut[];
    hasMore: boolean;
  }>({
    queryKey: key,
    queryFn: async () => {
      const qc = getGlobalQueryClient();
      const qcTargets = qc?.getQueryData<TargetOut[]>(qk.targets());
      const now = Date.now();
      const fetchTargets =
        qcTargets && qcTargets.length > 0
          ? Promise.resolve(qcTargets)
          : !_cachedTargets || now - _cachedTargetsAt > 60000
            ? targetsRepository.list().then((t) => {
                _cachedTargets = t;
                _cachedTargetsAt = now;
                qc?.setQueryData(qk.targets(), t);
                return t;
              })
            : Promise.resolve(_cachedTargets);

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
      const hasMore = page.hasMore;

      const sessionIds = [...new Set(recordings.map((r) => r.session_id))];
      const missingSessionIds = sessionIds.filter((id) => !_sessionCache.has(id));
      if (missingSessionIds.length > 0) {
        const fetched = await sessionsRepository.getMany(missingSessionIds);
        for (const s of fetched) cacheSession(s);
      }

      const targetById = indexBy(targets, (t) => t.id);
      const rows = recordings.map((recording) => {
        const session = _sessionCache.get(recording.session_id) ?? null;
        return {
          recording,
          session,
          target: session ? (targetById.get(session.target_id) ?? null) : null,
        };
      });
      return { rows, pageLength: recordings.length, targets, hasMore };
    },
    placeholderData: keepPreviousData,
    staleTime: 30000,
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

function Recordings() {
  const tr = useT();
  const [uiPrefs] = useState(() => loadRecordingsUiPrefs());
  const [limit, setLimit] = useState<number>(uiPrefs.limit);
  const [offset, setOffset] = useState(0);
  const [view, setView] = useState<"grid" | "list">(uiPrefs.view);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");

  // Debounce tìm kiếm 300ms tránh spam API và race condition
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  const [targetId, setTargetId] = useState<string | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const state = useRecordingsPage({ limit, offset, targetId, q: debouncedQuery, from, to });
  const deleteProgress = useDeleteProgressMap();

  const rows = state.data?.rows ?? [];
  const pageLength = state.data?.pageLength ?? 0;
  const targets = state.data?.targets ?? [];
  // BE tra X-Has-More chinh xac (limit+1); fallback doan theo pageLength === limit.
  const hasNextPage = state.data?.hasMore ?? pageLength === limit;

  // Doi bo loc -> ve trang dau, bo chon.
  useEffect(() => {
    setOffset(0);
    setSelected(new Set());
  }, [limit, targetId, debouncedQuery, from, to]);

  useEffect(() => {
    setSelected(new Set());
  }, [offset]);

  const clearFilters = () => {
    setQuery("");
    setFrom("");
    setTo("");
    setTargetId(null);
  };

  // Filter q/ngay da lam o BE (list loader) — FE khong con loc lai 1 trang.
  const filtered = rows;

  const filtersActive = !!query.trim() || !!from || !!to || !!targetId;
  const visibleIds = filtered.map((r) => r.recording.id);
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    setSelected((prev) => {
      if (visibleIds.every((id) => prev.has(id))) return new Set();
      return new Set(visibleIds);
    });
  }

  /**
   * Xoa hang loat.
   *
   * DELETE tra 202: backend chi danh dau state="deleting" roi worker don dep
   * nen. Vi vay sau khi goi xong ta KHONG bao "da xoa" ma bam theo SSE
   * `recording.delete_progress` de ve thanh tien trinh tren tung dong.
   */
  async function removeSelected() {
    const ids = [...selected];
    if (ids.length === 0) return;
    setDeleting(true);
    const failures: string[] = [];
    // `id` is a recording UUID; map it back to its storage key for a readable
    // label in the error toast (the rest of the page does the same).
    const labelById = new Map(rows.map((r) => [r.recording.id, r.recording.storage_key]));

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
          failures.push(
            `${storageKeyLabel(labelById.get(id) ?? id)}: ${describeApiError(res.reason).message}`,
          );
        }
      });
    }

    setDeleting(false);
    setConfirmOpen(false);
    setSelected(new Set());

    if (failures.length === 0) {
      toast.success(`Đã nhận yêu cầu xoá ${ids.length} bản ghi (202 accepted)`, {
        description: "Backend xoá bất đồng bộ; tiến trình hiện ngay trên từng dòng.",
      });
    } else {
      toast.error(`${failures.length}/${ids.length} yêu cầu xoá thất bại`, {
        description: failures.slice(0, 3).join(" · "),
      });
    }
    void state.refetch();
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
              : tr("recordings.subtitle")
                  .replace("{n}", String(pageLength))
                  .replace("{o}", String(offset))
        }
        actions={
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" onClick={state.refetch} disabled={state.loading}>
              <RefreshCw className={cn("h-3.5 w-3.5", state.loading && "animate-spin")} />
              {tr("page.recordings.refresh")}
            </Button>
            <div className="flex overflow-hidden rounded-md border border-border">
              <button
                onClick={() => {
                  setView("grid");
                  saveRecordingsUiPrefs({ view: "grid" });
                }}
                aria-label="Grid view"
                className={cn(
                  "touch-44 grid h-8 w-8 place-items-center",
                  view === "grid" && "bg-accent",
                )}
              >
                <Grid2X2 className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => {
                  setView("list");
                  saveRecordingsUiPrefs({ view: "list" });
                }}
                aria-label="List view"
                className={cn(
                  "touch-44 grid h-8 w-8 place-items-center",
                  view === "list" && "bg-accent",
                )}
              >
                <List className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        }
      />

      <div className="page-container">
        {/* Bo loc: tu khoa · target (server-side) · khoang ngày · số dòng mỗi trang */}
        <section className="panel flex flex-wrap items-end gap-3 p-4">
          <div className="relative min-w-[220px] flex-1">
            <label className="mb-1 block data-label">tìm kiếm</label>
            <Search className="pointer-events-none absolute left-3 top-[30px] h-4 w-4 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tr("page.recordings.filterPlaceholder")}
              className="bg-surface pl-9 font-mono"
            />
          </div>

          <div className="w-full min-w-[180px] sm:w-auto">
            <label className="mb-1 block data-label">target</label>
            <Select
              value={targetId ?? ALL}
              onValueChange={(v) => setTargetId(v === ALL ? null : v)}
            >
              <SelectTrigger className="bg-surface">
                <SelectValue placeholder={tr("page.recordings.allTargets")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>{tr("recordings.allTargets")}</SelectItem>
                {targets.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    @{t.username}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div>
            <label className="mb-1 block data-label">{tr("recordings.fromDate")}</label>
            <Input
              type="date"
              value={from}
              max={to || undefined}
              onChange={(e) => setFrom(e.target.value)}
              className="bg-surface font-mono"
            />
          </div>

          <div>
            <label className="mb-1 block data-label">{tr("recordings.toDate")}</label>
            <Input
              type="date"
              value={to}
              min={from || undefined}
              onChange={(e) => setTo(e.target.value)}
              className="bg-surface font-mono"
            />
          </div>

          <div className="w-[120px]">
            <label className="mb-1 block data-label">{tr("recordings.perPage")}</label>
            <Select
              value={String(limit)}
              onValueChange={(v) => {
                const next = Number(v) as RecordingsPageSize;
                setLimit(next);
                saveRecordingsUiPrefs({ limit: next });
              }}
            >
              <SelectTrigger className="bg-surface">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RECORDINGS_PAGE_SIZES.map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {n} / trang
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {filtersActive ? (
            <Button size="sm" variant="ghost" onClick={clearFilters}>
              <X className="h-3.5 w-3.5" /> {tr("recordings.clearFilters")}
            </Button>
          ) : null}
        </section>

        {/* Thanh thao tac hang loat */}
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={allSelected}
              onCheckedChange={toggleAll}
              disabled={visibleIds.length === 0}
            />
            {tr("recordings.selectAll").replace("{n}", String(visibleIds.length))}
          </label>
          {selected.size > 0 ? (
            <>
              <span className="font-mono text-[11px] text-muted-foreground">
                {tr("recordings.selected").replace("{n}", String(selected.size))}
              </span>
              <Button
                size="sm"
                variant="outline"
                className="border-destructive/40 text-destructive hover:bg-destructive/10"
                onClick={() => setConfirmOpen(true)}
                disabled={deleting}
              >
                {deleting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                {tr("recordings.deleteN").replace("{n}", String(selected.size))}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                {tr("recordings.deselect")}
              </Button>
            </>
          ) : null}
        </div>

        {state.initialLoading ? (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="panel h-52 animate-pulse bg-surface-2/40" />
            ))}
          </div>
        ) : state.error ? (
          <div className="panel">
            <LoadError error={state.error} onRetry={state.refetch} />
          </div>
        ) : filtered.length === 0 ? (
          <div className="panel space-y-3 p-14 text-center text-sm text-muted-foreground">
            <p>{filtersActive ? tr("recordings.emptyFiltered") : tr("recordings.emptyPage")}</p>
            {filtersActive ? (
              <Button size="sm" variant="outline" onClick={clearFilters}>
                <X className="h-3.5 w-3.5" /> {tr("recordings.clearFilters")}
              </Button>
            ) : null}
          </div>
        ) : view === "grid" ? (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {filtered.map((row, i) => (
              <RecordingCard
                key={row.recording.id}
                row={row}
                eager={i < 6}
                selected={selected.has(row.recording.id)}
                onToggle={() => toggle(row.recording.id)}
                progress={deleteProgress[row.recording.id] ?? null}
              />
            ))}
          </div>
        ) : (
          <section className="panel overflow-hidden">
            <div
              className={cn(
                LIST_GRID,
                "hidden border-b border-border px-5 py-2.5 data-label lg:grid",
              )}
            >
              <span />
              <span>storage_key</span>
              <span>duration</span>
              <span>size</span>
              <span>format</span>
              <span>created</span>
            </div>
            <div className="divide-y divide-border">
              {filtered.map((row) => {
                const progress = deleteProgress[row.recording.id] ?? null;
                return (
                  <div
                    key={row.recording.id}
                    className="px-5 py-3 transition hover:bg-surface-2/40"
                  >
                    <div className={LIST_GRID}>
                      <Checkbox
                        checked={selected.has(row.recording.id)}
                        onCheckedChange={() => toggle(row.recording.id)}
                        aria-label="Chọn bản ghi"
                      />
                      <Link
                        to="/recordings/$id"
                        params={{ id: row.recording.id }}
                        onMouseEnter={() => schedulePlaybackPrefetch(row.recording.id)}
                        onMouseLeave={() => cancelPlaybackPrefetch(row.recording.id)}
                        className="min-w-0"
                      >
                        <div className="truncate text-sm hover:text-primary">
                          {storageKeyLabel(row.recording.storage_key)}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                          {row.target ? <PlatformDot platform={row.target.platform} /> : null}
                          {row.target ? `@${row.target.username}` : tr("recordings.targetUnknown")}
                        </div>
                      </Link>
                      <div className={LIST_CELL}>
                        <span className={LIST_LABEL}>duration</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {fmtDuration(row.recording.duration_seconds)}
                        </span>
                      </div>
                      <div className={LIST_CELL}>
                        <span className={LIST_LABEL}>size</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {fmtBytes(row.recording.file_size_bytes)}
                        </span>
                      </div>
                      <div className={LIST_CELL}>
                        <span className={LIST_LABEL}>format</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {row.recording.format}
                        </span>
                      </div>
                      <div className={LIST_CELL}>
                        <span className={LIST_LABEL}>created</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {fmtAgo(row.recording.created_at)}
                        </span>
                      </div>
                    </div>
                    {progress ? <DeleteProgressBar progress={progress} className="mt-2" /> : null}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Endpoint không trả total nên phân trang thuần offset. */}
        <div className="flex items-center justify-between">
          <span className="font-mono text-[11px] text-muted-foreground">
            Trang {Math.floor(offset / limit) + 1} ·{" "}
            {rows.length > 0 ? `${offset + 1}–${offset + rows.length}` : "0 bản ghi"}
          </span>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={offset === 0 || state.loading}
              onClick={() => {
                setOffset(Math.max(0, offset - limit));
                window.scrollTo({ top: 0, behavior: "smooth" });
              }}
            >
              <ChevronLeft className="h-3.5 w-3.5" /> Trước
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!hasNextPage || state.loading}
              onClick={() => {
                setOffset(offset + limit);
                window.scrollTo({ top: 0, behavior: "smooth" });
              }}
            >
              Sau <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}
