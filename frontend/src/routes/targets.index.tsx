import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Compass,
  ListPlus,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { toast } from "sonner";
import { LoadError } from "@/components/load-error";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LiveBadge, PlatformDot, StatusPill } from "@/components/badges";
import { fmtAgo } from "@/lib/format";
import { describeApiError } from "@/lib/api-client";
import { API_LIMITS, type PlatformOut, type QualityPref, type TargetOut } from "@/lib/api-types";
import { targetsRepository } from "@/lib/repositories";
import { usePlatforms, useTargets } from "@/lib/queries";
import { useIsLive, useUploadProgress } from "@/hooks/use-live-events";
import { TargetAvatar } from "@/components/target-avatar";
import { UploadProgressBar } from "@/components/upload-progress";
import { Input } from "@/components/ui/input";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/**
 * Danh sach target.
 *
 * Doi ten tu `targets.tsx` sang `targets.index.tsx`: file cu la route CHA cua
 * `targets.$id.tsx` nhung khong render <Outlet/>, nen trang chi tiet khong bao
 * gio hien ra. Bay gio hai trang la anh em ngang hang.
 */
export const Route = createFileRoute("/targets/")({
  head: () => ({
    meta: [
      { title: "Targets — StreamKeeper" },
      { name: "description", content: "Watchlist of creators monitored for live streams." },
      { property: "og:title", content: "Targets — StreamKeeper" },
      { property: "og:description", content: "Watchlist of creators monitored for live streams." },
    ],
  }),
  component: Targets,
});

// Mobile/tablet (<lg): mỗi hàng là card xếp dọc đủ 6 trường; desktop (lg:) giữ nguyên
// lưới 6 cột như trước — không trường nào bị ẩn, chỉ đổi cách trình bày.
const GRID =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 lg:grid-cols-[minmax(0,3fr)_100px_120px_120px_140px_80px] lg:items-center lg:gap-4";
const CELL = "col-span-2 flex items-center justify-between gap-3 lg:col-span-1 lg:block";
const LABEL = "data-label lg:hidden";
const PAGE_SIZES = [5, 10, 15, 20, 50, 100] as const;

function Targets() {
  const tr = useT();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [pageSize, setPageSize] = useState<number>(10);
  const [page, setPage] = useState(0);
  const targetsState = useTargets();
  const platformsState = usePlatforms();

  const targets = useMemo(() => targetsState.data ?? [], [targetsState.data]);
  const needle = query.trim().toLowerCase();
  // Loc theo ca username, display_name va trang thai (active/paused/live/offline).
  const filtered = useMemo(() => {
    return targets.filter((t) => {
      const matchText =
        !needle ||
        t.username.toLowerCase().includes(needle) ||
        (t.display_name ?? "").toLowerCase().includes(needle);
      if (!matchText) return false;

      if (statusFilter === "active") {
        // Live backend uses "active"; the dev mock dataset uses "idle"/"recording".
        // Accept both vocabularies so the filter works in either mode.
        return t.status === "active" || t.status === "idle" || t.status === "recording";
      }
      if (statusFilter === "paused") return t.status === "paused";
      if (statusFilter === "live") return Boolean(t.is_live);
      if (statusFilter === "offline") return !t.is_live;
      return true;
    });
  }, [needle, statusFilter, targets]);

  // GET /api/v1/targets tra ve TOAN BO watchlist (khong co limit/offset nhu
  // /recordings), nen phan trang o day la client-side tren ket qua da loc.
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, pageCount - 1);
  const from = safePage * pageSize;
  const paged = filtered.slice(from, from + pageSize);

  // Doi tu khoa, bo loc hoac doi so dong/trang thi ve trang dau, tranh trang trong.
  useEffect(() => {
    setPage(0);
  }, [needle, statusFilter, pageSize]);

  const liveCount = targets.filter((t) => t.is_live).length;
  const subtitle = targetsState.initialLoading
    ? "Loading targets…"
    : targetsState.error
      ? "Could not load targets"
      : tr("targets.subtitlePage")
          .replace("{total}", String(targets.length))
          .replace("{live}", String(liveCount))
          .replace("{p}", String(safePage + 1))
          .replace("{pages}", String(pageCount));

  return (
    <>
      <Topbar
        title={tr("page.targets.title")}
        subtitle={subtitle}
        actions={
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={targetsState.refetch}
              disabled={targetsState.loading}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${targetsState.loading ? "animate-spin" : ""}`} />{" "}
              {tr("common.refresh")}
            </Button>
            <BulkAddTargetDialog
              platforms={platformsState.data ?? []}
              onCreated={targetsState.refetch}
            />
            <AddTargetDialog
              platforms={platformsState.data ?? []}
              onCreated={targetsState.refetch}
            />
          </div>
        }
      />

      <div className="page-container">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-[200px] max-w-sm flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tr("page.targets.filterPlaceholder")}
              className="bg-surface pl-9 font-mono"
            />
          </div>
          <div className="flex items-center gap-2">
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger className="h-9 min-w-[150px] bg-surface">
                <SelectValue placeholder={tr("page.targets.statusFilter")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{tr("page.targets.filterAll")}</SelectItem>
                <SelectItem value="active">{tr("page.targets.filterActive")}</SelectItem>
                <SelectItem value="paused">{tr("page.targets.filterPaused")}</SelectItem>
                <SelectItem value="live">{tr("page.targets.filterLive")}</SelectItem>
                <SelectItem value="offline">{tr("page.targets.filterOffline")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-2">
            <span className="data-label">{tr("page.targets.page")}</span>
            <Select value={String(pageSize)} onValueChange={(v) => setPageSize(Number(v))}>
              <SelectTrigger className="h-9 w-[88px] bg-surface">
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
        </div>

        <section className="panel overflow-hidden">
          {/* Hàng tiêu đề cột chỉ hiện ở desktop; dưới lg nhãn nằm trong từng card. */}
          <div className={`${GRID} hidden border-b border-border px-5 py-2.5 data-label lg:grid`}>
            <span>target</span>
            <span>status</span>
            <span>quality</span>
            <span>interval</span>
            <span>last checked</span>
            <span className="text-right">actions</span>
          </div>

          {targetsState.initialLoading ? (
            <TargetRowsSkeleton />
          ) : targetsState.error ? (
            <LoadError error={targetsState.error} onRetry={targetsState.refetch} />
          ) : filtered.length === 0 ? (
            <div className="p-14 text-center text-sm text-muted-foreground">
              {targets.length === 0
                ? tr("page.targets.empty")
                : tr("page.targets.emptyFiltered").replace("{q}", query)}
            </div>
          ) : (
            <div className="divide-y divide-border">
              {paged.map((t) => (
                <TargetRow key={t.id} target={t} onChanged={targetsState.refetch} />
              ))}
            </div>
          )}
        </section>

        {/* Phan trang client-side: dong bo cach hien thi voi trang /recordings. */}
        {!targetsState.initialLoading && !targetsState.error && filtered.length > 0 ? (
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] text-muted-foreground">
              {tr("page.targets.pageLabel")
                .replace("{from}", String(from + 1))
                .replace("{to}", String(from + paged.length))
                .replace("{total}", String(filtered.length))}
            </span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={safePage === 0}
                onClick={() => setPage(safePage - 1)}
              >
                <ChevronLeft className="h-3.5 w-3.5" /> {tr("common.previous")}
              </Button>
              <span className="font-mono text-[11px] text-muted-foreground">
                {safePage + 1}/{pageCount}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={safePage >= pageCount - 1}
                onClick={() => setPage(safePage + 1)}
              >
                {tr("common.next")} <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}

function TargetRow({ target, onChanged }: { target: TargetOut; onChanged: () => void }) {
  const tr = useT();
  const live = useIsLive(target);
  const upload = useUploadProgress(target.id);
  const [busy, setBusy] = useState<"toggle" | "delete" | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const paused = target.status === "paused";
  const isError = target.status === "error";

  async function toggleEnabled() {
    setBusy("toggle");
    setError(null);
    try {
      await targetsRepository.update(target.id, { enabled: paused || isError });
      onChanged();
    } catch (err) {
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
      toast.success(tr("target.deletedToast").replace("{username}", target.username), {
        description: tr("target.deletedToastDesc")
          .replace("{sessions}", String(result.stopped_sessions?.length ?? 0))
          .replace("{recordings}", String(result.deleting_recordings?.length ?? 0)),
      });
      setConfirmOpen(false);
      onChanged();
    } catch (err) {
      setError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
      setBusy(null);
    }
  }

  return (
    <div className="px-5 py-3 transition hover:bg-surface-2/40">
      <div className={GRID}>
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title={tr("page.target.deleteTitle").replace("{username}", target.username)}
          description={tr("page.target.deleteDescription")}
          confirmLabel={tr("page.target.deleteConfirm")}
          destructive
          loading={busy === "delete"}
          onConfirm={() => void remove()}
        />
        <div className="flex min-w-0 items-center gap-3">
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
              className="truncate text-sm font-medium hover:text-primary"
            >
              {target.display_name ? (
                <>
                  {target.display_name}{" "}
                  <span className="font-mono text-[11px] text-muted-foreground">
                    @{target.username}
                  </span>
                </>
              ) : (
                <>@{target.username}</>
              )}
            </Link>
            <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
              <PlatformDot platform={target.platform} />
              <LiveBadge live={live} />
            </div>
            {error ? (
              <div className="mt-1 text-[11px] text-destructive">
                {describeApiError(error).message}
              </div>
            ) : null}
          </div>
        </div>

        <div className={CELL}>
          <span className={LABEL}>status</span>
          <StatusPill status={target.status} />
        </div>
        <div className={CELL}>
          <span className={LABEL}>quality</span>
          <span className="font-mono text-xs text-muted-foreground">{target.quality_pref}</span>
        </div>
        <div className={CELL}>
          <span className={LABEL}>interval</span>
          <span className="font-mono text-xs text-muted-foreground">
            {target.check_interval_seconds}s
          </span>
        </div>
        <div className={CELL}>
          <span className={LABEL}>last checked</span>
          <span className="truncate font-mono text-xs text-muted-foreground">
            {target.last_checked_at ? fmtAgo(target.last_checked_at) : "—"}
          </span>
        </div>

        <div className="mt-1 flex items-center justify-end gap-1.5 max-lg:col-start-2 max-lg:row-start-1 lg:mt-0">
          {/* PATCH /targets/{id} with {enabled} is the only documented pause/resume.
            The old "Force check" button had no endpoint behind it and is gone. */}
          <button
            onClick={toggleEnabled}
            disabled={busy !== null}
            aria-label={paused ? "Resume target" : isError ? "Retry target" : "Pause target"}
            title={paused ? "Tiếp tục theo dõi" : isError ? "Thử lại target (xoá lỗi)" : "Tạm dừng"}
            className="touch-44 grid h-7 w-7 place-items-center rounded border border-border text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            {busy === "toggle" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : paused ? (
              <Play className="h-3.5 w-3.5" />
            ) : isError ? (
              <RefreshCw className="h-3.5 w-3.5 text-warn" />
            ) : (
              <Pause className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            onClick={() => setConfirmOpen(true)}
            disabled={busy !== null}
            aria-label="Delete target"
            className="touch-44 grid h-7 w-7 place-items-center rounded border border-border text-muted-foreground transition hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
          >
            {busy === "delete" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* Sau khi bam Stop, backend phat SSE `session.upload_progress`; truoc day
          FE khong ve gi nen man hinh nhu bi treo. */}
      {upload ? <UploadProgressBar progress={upload} className="mt-3" /> : null}
    </div>
  );
}

function TargetRowsSkeleton() {
  return (
    <div className="divide-y divide-border">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className={`${GRID} px-5 py-3`}>
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 shrink-0 animate-pulse rounded-full bg-surface-2" />
            <div className="h-4 w-40 animate-pulse rounded bg-surface-2" />
          </div>
          <div className="h-4 w-16 animate-pulse rounded bg-surface-2" />
          <div className="h-4 w-14 animate-pulse rounded bg-surface-2" />
          <div className="h-4 w-12 animate-pulse rounded bg-surface-2" />
          <div className="h-4 w-20 animate-pulse rounded bg-surface-2" />
          <div className="ml-auto h-7 w-16 animate-pulse rounded bg-surface-2" />
        </div>
      ))}
    </div>
  );
}

/** Shared error panel with retry, reused by other screens. */

function AddTargetDialog({
  platforms,
  onCreated,
}: {
  platforms: PlatformOut[];
  onCreated: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [platform, setPlatform] = useState("tiktok");
  const [username, setUsername] = useState("");
  const [quality, setQuality] = useState<QualityPref>("source");
  const [interval, setIntervalValue] = useState("60");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit() {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      // TargetCreate only accepts {platform, username}; quality and interval
      // are PATCH-only, so a second call applies them when they differ.
      const created = await targetsRepository.create({ platform, username: username.trim() });
      const intervalSeconds = Number(interval);
      if (quality !== created.quality_pref || intervalSeconds !== created.check_interval_seconds) {
        await targetsRepository.update(created.id, {
          quality_pref: quality,
          check_interval_seconds: intervalSeconds,
        });
      }
      setOpen(false);
      setUsername("");
      onCreated();
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  const described = error ? describeApiError(error) : null;
  const enabledPlatforms = platforms.filter((p) => p.is_enabled);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm">
          <Plus className="h-3.5 w-3.5" /> Add target
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add target</DialogTitle>
          <DialogDescription>
            Nhập trực tiếp username của streamer để thêm ngay vào danh sách theo dõi.
          </DialogDescription>
        </DialogHeader>
        <div className="rounded-md border border-primary/20 bg-primary/5 p-2.5 text-[11px] text-muted-foreground flex items-center justify-between gap-2">
          <span>Chưa biết username chính xác? Bạn có thể tìm kiếm theo từ khóa.</span>
          <Link
            to="/discovery"
            className="text-primary hover:underline font-medium shrink-0 flex items-center gap-1"
            onClick={() => setOpen(false)}
          >
            <span>Sang Discovery</span>
            <Compass className="h-3 w-3" />
          </Link>
        </div>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Platform</Label>
            <Select value={platform} onValueChange={setPlatform}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(enabledPlatforms.length > 0
                  ? enabledPlatforms
                  : [{ code: "tiktok", display_name: "TikTok", is_enabled: true }]
                ).map((p) => (
                  <SelectItem key={p.code} value={p.code}>
                    {p.display_name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="add-target-username">Username</Label>
            <Input
              id="add-target-username"
              // Radix Dialog moves focus to the content on open; autoFocus on the
              // field makes the caret land in Username straight away.
              autoFocus
              autoComplete="off"
              spellCheck={false}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && username.trim() && !submitting) void submit();
              }}
              placeholder="luna.streams"
              className="font-mono"
            />
            <p className="text-[11px] text-muted-foreground">
              Bắt buộc — bỏ trống sẽ nhận 422 <code>error.target_username_required</code>.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Quality</Label>
              <Select value={quality} onValueChange={(v) => setQuality(v as QualityPref)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="source">source</SelectItem>
                  <SelectItem value="fhd">fhd (1080p)</SelectItem>
                  <SelectItem value="hd">hd (720p)</SelectItem>
                  <SelectItem value="sd">sd</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Check interval</Label>
              <Select value={interval} onValueChange={setIntervalValue}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={String(API_LIMITS.checkIntervalSeconds.min)}>
                    {API_LIMITS.checkIntervalSeconds.min}s (tối thiểu)
                  </SelectItem>
                  <SelectItem value="10">10s</SelectItem>
                  <SelectItem value="30">30s</SelectItem>
                  <SelectItem value="60">60s</SelectItem>
                  <SelectItem value="300">5 phút</SelectItem>
                  <SelectItem value="900">15 phút</SelectItem>
                  <SelectItem value={String(API_LIMITS.checkIntervalSeconds.max)}>
                    1 giờ (tối đa)
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          {described ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2">
              <div className="text-xs font-medium text-destructive">{described.title}</div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">{described.message}</div>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={submitting || !username.trim()}>
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Add target
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function parseBulkHandles(raw: string): string[] {
  const tokens = raw.split(/[\n,\s]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of tokens) {
    const trimmed = tok.trim();
    if (!trimmed) continue;
    const match = /\/@([A-Za-z0-9_.-]+)/.exec(trimmed);
    const clean = (match ? match[1] : trimmed).replace(/^@+/, "").trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function BulkAddTargetDialog({
  platforms,
  onCreated,
}: {
  platforms: PlatformOut[];
  onCreated: () => void;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [platform, setPlatform] = useState("tiktok");
  const [rawText, setRawText] = useState("");
  const [quality, setQuality] = useState<QualityPref>("source");
  const [interval, setIntervalValue] = useState("60");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const parsedHandles = useMemo(() => parseBulkHandles(rawText), [rawText]);
  const enabledPlatforms = platforms.filter((p) => p.is_enabled);
  const described = error ? describeApiError(error) : null;

  async function submit() {
    if (submitting || parsedHandles.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await targetsRepository.createBulk({
        platform,
        usernames: parsedHandles,
        quality_pref: quality,
        check_interval_seconds: Number(interval),
      });
      toast.success(
        tr("targets.bulkSuccess")
          .replace("{created}", String(res.created_count))
          .replace("{existing}", String(res.existing_count)),
      );
      setOpen(false);
      setRawText("");
      onCreated();
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          <ListPlus className="h-3.5 w-3.5" /> {tr("targets.bulkButton")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{tr("targets.bulkTitle")}</DialogTitle>
          <DialogDescription>{tr("targets.bulkDescription")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Platform</Label>
            <Select value={platform} onValueChange={setPlatform}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(enabledPlatforms.length > 0
                  ? enabledPlatforms
                  : [{ code: "tiktok", display_name: "TikTok", is_enabled: true }]
                ).map((p) => (
                  <SelectItem key={p.code} value={p.code}>
                    {p.display_name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bulk-target-usernames">Handles / URLs</Label>
            <textarea
              id="bulk-target-usernames"
              rows={6}
              autoFocus
              spellCheck={false}
              value={rawText}
              onChange={(e) => setRawText(e.target.value)}
              placeholder={tr("targets.bulkPlaceholder")}
              className="w-full rounded-md border border-border bg-surface px-3 py-2 font-mono text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
            <p className="font-mono text-[11px] text-muted-foreground">
              {tr("targets.bulkCount").replace("{n}", String(parsedHandles.length))}
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Quality</Label>
              <Select value={quality} onValueChange={(v) => setQuality(v as QualityPref)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="source">source</SelectItem>
                  <SelectItem value="fhd">fhd (1080p)</SelectItem>
                  <SelectItem value="hd">hd (720p)</SelectItem>
                  <SelectItem value="sd">sd</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Check interval</Label>
              <Select value={interval} onValueChange={setIntervalValue}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="30">30s</SelectItem>
                  <SelectItem value="60">60s</SelectItem>
                  <SelectItem value="120">2 phút</SelectItem>
                  <SelectItem value="300">5 phút</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          {described ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2">
              <div className="text-xs font-medium text-destructive">{described.title}</div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">{described.message}</div>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={submitting}>
            {tr("common.cancel")}
          </Button>
          <Button onClick={submit} disabled={submitting || parsedHandles.length === 0}>
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            {tr("targets.bulkSubmit").replace("{n}", String(parsedHandles.length))}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
