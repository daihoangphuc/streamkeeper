import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import {
  ArrowLeft,
  Clock,
  Eye,
  Film,
  Grid2X2,
  HardDrive,
  List,
  Play,
  Radio,
  RefreshCw,
  Search,
  ShieldCheck,
  User as UserIcon,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { AdminGuard } from "@/components/admin-guard";
import { Topbar } from "@/components/app-shell";
import { LiveBadge, PlatformDot, StatusPill } from "@/components/badges";
import { LoadError } from "@/components/load-error";
import { RecordingThumb } from "@/components/recording-thumb";
import { TargetAvatar } from "@/components/target-avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { stripTrailingSlashes } from "@/lib/api-client";
import type { RecordingOut, TargetOut } from "@/lib/api-types";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { qk } from "@/lib/queries";
import { formatRecordingTitle } from "@/lib/recording-display";
import { recordingsRepository } from "@/lib/repositories/recordings";
import { targetsRepository } from "@/lib/repositories/targets";
import { usersRepository } from "@/lib/repositories/users";
import { cn } from "@/lib/utils";

type InspectSearch = {
  tab?: "targets" | "recordings";
  target?: string;
  preview?: "user";
};

function UserWorkspaceGuard() {
  return (
    <AdminGuard>
      <UserWorkspacePage />
    </AdminGuard>
  );
}

export const Route = createFileRoute("/users_/$id")({
  validateSearch: (search: Record<string, unknown>): InspectSearch => {
    const out: InspectSearch = {};
    if (search.tab === "targets" || search.tab === "recordings") {
      out.tab = search.tab;
    }
    if (typeof search.target === "string" && search.target) {
      out.target = search.target;
    }
    if (search.preview === "user") {
      out.preview = "user";
    }
    return out;
  },
  head: () => ({
    meta: [{ title: "User Workspace — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: UserWorkspaceGuard,
});

const ALL_TARGET = "__all__";
const REC_PAGE_SIZE = 24;

function formatPlanLabel(
  tier: string,
  isExpired: boolean,
  trialDays: number | null | undefined,
): string {
  if (isExpired || tier === "expired") return "Expired";
  if (tier === "unlimited") return "Unlimited";
  if (tier === "studio") return "Studio";
  if (tier === "pro") return "Pro";
  if (typeof trialDays === "number" && trialDays > 0) {
    return `Trial (${trialDays}d)`;
  }
  return "7-day Trial";
}

function UserWorkspacePage() {
  const lang = useLang();
  const { id } = Route.useParams();
  const initialSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();

  const [activeTab, setActiveTab] = useState<"targets" | "recordings">(
    initialSearch.tab ?? "targets",
  );
  const [userPreviewMode, setUserPreviewMode] = useState<boolean>(initialSearch.preview === "user");
  const [targetQuery, setTargetQuery] = useState("");
  const [targetStatus, setTargetStatus] = useState<string>("all");

  const [recQuery, setRecQuery] = useState("");
  const [debouncedRecQuery, setDebouncedRecQuery] = useState("");
  const [recTargetId, setRecTargetId] = useState<string | null>(initialSearch.target ?? null);
  const [recFrom, setRecFrom] = useState("");
  const [recTo, setRecTo] = useState("");
  const [recOffset, setRecOffset] = useState(0);
  const [recView, setRecView] = useState<"grid" | "list">("grid");

  useEffect(() => {
    const trimmed = recQuery.trim();
    const timer = window.setTimeout(() => {
      setDebouncedRecQuery((prev) => {
        if (prev !== trimmed) setRecOffset(0);
        return trimmed;
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [recQuery]);

  useEffect(() => {
    if (stripTrailingSlashes(router.state.location.pathname) !== `/users/${id}`) return;
    const next: InspectSearch = {};
    if (activeTab !== "targets") next.tab = activeTab;
    if (recTargetId) next.target = recTargetId;
    if (userPreviewMode) next.preview = "user";
    if (
      initialSearch.tab === next.tab &&
      initialSearch.target === next.target &&
      initialSearch.preview === next.preview
    ) {
      return;
    }
    void navigate({ search: next, replace: true });
  }, [
    id,
    activeTab,
    recTargetId,
    userPreviewMode,
    initialSearch.tab,
    initialSearch.target,
    initialSearch.preview,
    navigate,
    router,
  ]);

  const workspaceQuery = useQuery({
    queryKey: qk.userWorkspace(id),
    queryFn: () => usersRepository.inspectWorkspace(id),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const targetsQuery = useQuery<TargetOut[]>({
    queryKey: qk.userTargets(id),
    queryFn: () => targetsRepository.list({ userId: id }),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const recordingsQuery = useQuery<{ rows: RecordingOut[]; hasMore: boolean }>({
    queryKey: qk.userRecordingsPage(id, {
      targetId: recTargetId,
      q: debouncedRecQuery.toLowerCase(),
      from: recFrom,
      to: recTo,
      offset: recOffset,
      limit: REC_PAGE_SIZE,
    }),
    queryFn: () =>
      recordingsRepository.listPage({
        user_id: id,
        target_id: recTargetId ?? undefined,
        q: debouncedRecQuery || undefined,
        date_from: recFrom || undefined,
        date_to: recTo || undefined,
        offset: recOffset,
        limit: REC_PAGE_SIZE,
      }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const workspace = workspaceQuery.data ?? null;
  const inspectedUser = workspace?.user ?? null;
  const targets = useMemo(() => targetsQuery.data ?? [], [targetsQuery.data]);
  const targetById = useMemo(() => new Map(targets.map((t) => [t.id, t])), [targets]);
  const recordings = useMemo(() => recordingsQuery.data?.rows ?? [], [recordingsQuery.data?.rows]);
  const hasMoreRecs = Boolean(recordingsQuery.data?.hasMore);

  const filteredTargets = useMemo(() => {
    const needle = targetQuery.trim().toLowerCase();
    return targets.filter((t) => {
      const matchText =
        !needle ||
        t.username.toLowerCase().includes(needle) ||
        (t.display_name ?? "").toLowerCase().includes(needle);
      if (!matchText) return false;
      if (targetStatus === "active") return t.status === "active";
      if (targetStatus === "paused") return t.status === "paused";
      if (targetStatus === "live") return Boolean(t.is_live);
      if (targetStatus === "offline") return !t.is_live;
      return true;
    });
  }, [targets, targetQuery, targetStatus]);

  const isRefreshing =
    workspaceQuery.isFetching || targetsQuery.isFetching || recordingsQuery.isFetching;

  function refreshAll() {
    void workspaceQuery.refetch();
    void targetsQuery.refetch();
    void recordingsQuery.refetch();
  }

  const showTechColumns = !userPreviewMode;
  const inspectEmail = inspectedUser?.email ?? "";

  const inspectSearchParams = useMemo(() => {
    const out: Record<string, string> = { inspectUser: id };
    if (inspectEmail) out.inspectEmail = inspectEmail;
    if (userPreviewMode) out.preview = "user";
    return out;
  }, [id, inspectEmail, userPreviewMode]);

  return (
    <>
      <Topbar
        title={
          inspectedUser ? inspectedUser.name || inspectedUser.email.split("@")[0] : "User Workspace"
        }
        subtitle={
          inspectedUser ? `${inspectedUser.email} · Read-only inspection` : "Loading user profile…"
        }
        actions={
          <div className="flex items-center gap-1.5 sm:gap-2">
            <Button
              type="button"
              size="sm"
              variant={userPreviewMode ? "default" : "outline"}
              onClick={() => setUserPreviewMode((prev) => !prev)}
              aria-label={userPreviewMode ? "Switch to Admin view" : "Preview User UI"}
              title={userPreviewMode ? "Switch to Admin view" : "Preview User UI"}
              className="touch-44"
            >
              {userPreviewMode ? (
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <UserIcon className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span className="hidden sm:inline">
                {userPreviewMode ? "Admin view" : "Preview User UI"}
              </span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={refreshAll}
              disabled={isRefreshing}
              aria-label="Refresh"
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", isRefreshing && "animate-spin")}
                aria-hidden="true"
              />
              <span className="hidden sm:inline">Refresh</span>
            </Button>
          </div>
        }
      />

      <div className="page-container">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link
            to="/users"
            className="touch-44 inline-flex min-h-[44px] items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground sm:min-h-7"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            Back to User Management
          </Link>
        </div>

        {/* Read-only inspection banner */}
        <section
          role="status"
          className="flex flex-col justify-between gap-3 rounded-2xl border border-warn/35 bg-warn/10 p-4 sm:flex-row sm:items-center"
        >
          <div className="flex items-start gap-3">
            <Eye className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden="true" />
            <div className="space-y-0.5 text-xs">
              <div className="font-semibold text-foreground">
                {`Inspecting ${inspectedUser?.email ?? id} — Read-Only Mode`}
              </div>
              <p className="text-muted-foreground">
                {userPreviewMode
                  ? "User UI Preview active: technical columns hidden to mirror the end-user view. All destructive actions are disabled."
                  : "You can inspect monitored channels, capture sessions, and play recordings directly. This inspection has been recorded in the audit log."}
              </p>
            </div>
          </div>
          <Badge
            variant="outline"
            className="w-fit shrink-0 border-warn/40 bg-background text-warn"
          >
            {userPreviewMode ? "User UI Preview" : "Read-Only · Audit logged"}
          </Badge>
        </section>

        {workspaceQuery.error ? (
          <div className="panel">
            <LoadError error={workspaceQuery.error} onRetry={() => void workspaceQuery.refetch()} />
          </div>
        ) : workspaceQuery.isPending && !workspace ? (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="panel sk-shimmer h-24 bg-surface-2/40" />
            ))}
          </div>
        ) : workspace && inspectedUser ? (
          <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="card-featured rounded-2xl p-4">
              <div className="data-label">Plan & Quota</div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span className="font-display text-base font-bold text-foreground">
                  {formatPlanLabel(
                    inspectedUser.plan_tier,
                    inspectedUser.is_plan_expired,
                    inspectedUser.trial_days_remaining,
                  )}
                </span>
                {inspectedUser.is_suspended ? (
                  <Badge
                    variant="outline"
                    className="border-destructive/40 bg-destructive/10 text-[10px] text-destructive"
                  >
                    Suspended
                  </Badge>
                ) : null}
              </div>
              <div className="mt-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                {inspectedUser.targets_count} /{" "}
                {inspectedUser.is_unlimited ? "∞" : inspectedUser.max_targets} channels · MP4{" "}
                {inspectedUser.can_export_mp4 ? "on" : "locked"}
              </div>
            </div>

            <div className="panel p-4">
              <div className="data-label">Monitored Channels</div>
              <div className="mt-1.5 flex items-center gap-2 font-display text-base font-bold tabular-nums">
                <Radio className="h-4 w-4 text-primary" aria-hidden="true" />
                <span>{inspectedUser.targets_count}</span>
              </div>
              <div className="mt-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                {workspace.live_targets_count} live · {workspace.active_targets_count} active ·{" "}
                {workspace.paused_targets_count} paused
              </div>
            </div>

            <div className="panel p-4">
              <div className="data-label">Saved Recordings</div>
              <div className="mt-1.5 flex items-center gap-2 font-display text-base font-bold tabular-nums">
                <Film className="h-4 w-4 text-cobalt-text" aria-hidden="true" />
                <span>{inspectedUser.recordings_count}</span>
              </div>
              <div className="mt-1 inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                <Clock className="h-3 w-3" aria-hidden="true" />
                {fmtDuration(workspace.total_recording_seconds)}
              </div>
            </div>

            <div className="panel p-4">
              <div className="data-label">Archive Storage</div>
              <div className="mt-1.5 flex items-center gap-2 font-display text-base font-bold tabular-nums">
                <HardDrive className="h-4 w-4 text-success" aria-hidden="true" />
                <span>{fmtBytes(workspace.total_recording_bytes)}</span>
              </div>
              <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                Joined {fmtAgo(inspectedUser.created_at)}
              </div>
            </div>
          </section>
        ) : null}

        {/* Tab switcher */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle pb-3">
          <div
            className="inline-flex rounded-xl border border-border-subtle bg-surface-2/75 p-1"
            role="tablist"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "targets"}
              onClick={() => setActiveTab("targets")}
              className={cn(
                "inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors",
                activeTab === "targets"
                  ? "bg-primary-fill text-primary-fill-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Radio className="h-3.5 w-3.5" aria-hidden="true" />
              Channels
              <span className="rounded-md bg-background/20 px-1.5 py-0.5 font-mono text-[10px] tabular-nums">
                {targets.length}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "recordings"}
              onClick={() => setActiveTab("recordings")}
              className={cn(
                "inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors",
                activeTab === "recordings"
                  ? "bg-primary-fill text-primary-fill-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Film className="h-3.5 w-3.5" aria-hidden="true" />
              Recordings
              <span className="rounded-md bg-background/20 px-1.5 py-0.5 font-mono text-[10px] tabular-nums">
                {inspectedUser?.recordings_count ?? recordings.length}
              </span>
            </button>
          </div>

          {activeTab === "recordings" ? (
            <div className="flex overflow-hidden rounded-xl border border-border-subtle bg-surface-2/60 p-0.5">
              <button
                type="button"
                aria-pressed={recView === "grid"}
                onClick={() => setRecView("grid")}
                aria-label="Grid view"
                className={cn(
                  "grid h-8 w-8 place-items-center rounded-lg transition-colors",
                  recView === "grid"
                    ? "bg-cobalt-soft text-cobalt-text"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Grid2X2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-pressed={recView === "list"}
                onClick={() => setRecView("list")}
                aria-label="List view"
                className={cn(
                  "grid h-8 w-8 place-items-center rounded-lg transition-colors",
                  recView === "list"
                    ? "bg-cobalt-soft text-cobalt-text"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <List className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          ) : null}
        </div>

        {/* TAB 1: TARGETS */}
        {activeTab === "targets" ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative w-full sm:max-w-sm sm:flex-1">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  value={targetQuery}
                  onChange={(e) => setTargetQuery(e.target.value)}
                  placeholder="Filter by username or name…"
                  aria-label="Filter monitored channels"
                  className="bg-input-bg pl-9 font-mono"
                />
              </div>
              <Select value={targetStatus} onValueChange={setTargetStatus}>
                <SelectTrigger className="h-9 w-full bg-input-bg sm:w-[160px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All statuses</SelectItem>
                  <SelectItem value="active">Active</SelectItem>
                  <SelectItem value="paused">Paused</SelectItem>
                  <SelectItem value="live">Live</SelectItem>
                  <SelectItem value="offline">Offline</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <section className="panel overflow-hidden">
              {targetsQuery.isPending && !targetsQuery.data ? (
                <div className="space-y-3 p-5">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="sk-shimmer h-12 rounded bg-surface-2" />
                  ))}
                </div>
              ) : targetsQuery.error ? (
                <LoadError error={targetsQuery.error} onRetry={() => void targetsQuery.refetch()} />
              ) : filteredTargets.length === 0 ? (
                <div className="p-12 text-center text-sm text-muted-foreground">
                  {targets.length === 0
                    ? "This user is not monitoring any channels yet."
                    : "No channels match the current filter."}
                </div>
              ) : (
                <div className="divide-y divide-border-subtle">
                  {filteredTargets.map((t) => (
                    <div
                      key={t.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 transition-colors hover:bg-surface-2/55"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <TargetAvatar
                          username={t.username}
                          displayName={t.display_name}
                          avatarUrl={t.avatar_url}
                          live={t.is_live}
                          size={38}
                        />
                        <div className="min-w-0">
                          <Link
                            to="/targets/$id"
                            params={{ id: t.id }}
                            search={inspectSearchParams as never}
                            className="block truncate text-sm font-medium hover:text-primary"
                          >
                            {t.display_name ? (
                              <>
                                {t.display_name}{" "}
                                <span className="font-mono text-[11px] text-muted-foreground">
                                  @{t.username}
                                </span>
                              </>
                            ) : (
                              <>@{t.username}</>
                            )}
                          </Link>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                            <PlatformDot platform={t.platform} />
                            <LiveBadge live={t.is_live} friendly={userPreviewMode} />
                            <StatusPill status={t.status} friendly={userPreviewMode} />
                            {showTechColumns ? (
                              <>
                                <span>· {t.quality_pref}</span>
                                <span>· {t.check_interval_seconds}s</span>
                              </>
                            ) : null}
                            <span>
                              · Last live: {t.last_live_at ? fmtAgo(t.last_live_at) : "—"}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            setRecTargetId(t.id);
                            setRecOffset(0);
                            setActiveTab("recordings");
                          }}
                        >
                          <Film className="h-3.5 w-3.5" aria-hidden="true" />
                          Recordings
                        </Button>
                        <Button asChild size="xs" variant="ghost">
                          <Link
                            to="/targets/$id"
                            params={{ id: t.id }}
                            search={inspectSearchParams as never}
                          >
                            Details
                          </Link>
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        ) : (
          /* TAB 2: RECORDINGS */
          <div className="space-y-4">
            <section className="panel grid grid-cols-1 gap-3 p-4 sm:flex sm:flex-wrap sm:items-end">
              <div className="w-full sm:min-w-[200px] sm:flex-1">
                <label htmlFor="inspect-rec-q" className="mb-1 block data-label">
                  search
                </label>
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    id="inspect-rec-q"
                    type="search"
                    value={recQuery}
                    onChange={(e) => setRecQuery(e.target.value)}
                    placeholder="Search by channel or title…"
                    className="bg-input-bg pl-9 font-mono"
                  />
                </div>
              </div>

              <div className="w-full sm:w-auto sm:min-w-[180px]">
                <label htmlFor="inspect-rec-target" className="mb-1 block data-label">
                  Channel
                </label>
                <Select
                  value={recTargetId ?? ALL_TARGET}
                  onValueChange={(v) => {
                    setRecTargetId(v === ALL_TARGET ? null : v);
                    setRecOffset(0);
                  }}
                >
                  <SelectTrigger id="inspect-rec-target" className="bg-input-bg">
                    <SelectValue placeholder="All channels" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ALL_TARGET}>All channels</SelectItem>
                    {targets.map((t) => (
                      <SelectItem key={t.id} value={t.id}>
                        {t.display_name ? `${t.display_name} (@${t.username})` : `@${t.username}`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="grid grid-cols-1 gap-3 min-[380px]:grid-cols-2 sm:contents">
                <div>
                  <label htmlFor="inspect-rec-from" className="mb-1 block data-label">
                    from
                  </label>
                  <Input
                    id="inspect-rec-from"
                    type="date"
                    value={recFrom}
                    max={recTo || undefined}
                    onChange={(e) => {
                      setRecFrom(e.target.value);
                      setRecOffset(0);
                    }}
                    className="bg-input-bg font-mono"
                  />
                </div>
                <div>
                  <label htmlFor="inspect-rec-to" className="mb-1 block data-label">
                    to
                  </label>
                  <Input
                    id="inspect-rec-to"
                    type="date"
                    value={recTo}
                    min={recFrom || undefined}
                    onChange={(e) => {
                      setRecTo(e.target.value);
                      setRecOffset(0);
                    }}
                    className="bg-input-bg font-mono"
                  />
                </div>
              </div>

              {recQuery || recTargetId || recFrom || recTo ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setRecQuery("");
                    setDebouncedRecQuery("");
                    setRecTargetId(null);
                    setRecFrom("");
                    setRecTo("");
                    setRecOffset(0);
                  }}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                  Clear
                </Button>
              ) : null}
            </section>

            {recordingsQuery.isPending && !recordingsQuery.data ? (
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="panel overflow-hidden">
                    <div className="sk-shimmer aspect-video w-full" />
                    <div className="space-y-2 p-4">
                      <div className="sk-shimmer h-4 w-3/4 rounded" />
                      <div className="sk-shimmer h-3 w-1/2 rounded" />
                    </div>
                  </div>
                ))}
              </div>
            ) : recordingsQuery.error ? (
              <div className="panel">
                <LoadError
                  error={recordingsQuery.error}
                  onRetry={() => void recordingsQuery.refetch()}
                />
              </div>
            ) : recordings.length === 0 ? (
              <div className="panel p-12 text-center text-sm text-muted-foreground">
                No recordings found for this user.
              </div>
            ) : recView === "grid" ? (
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {recordings.map((r) => {
                  const tgt = r.target_id ? (targetById.get(r.target_id) ?? null) : null;
                  const title = formatRecordingTitle({ recording: r, target: tgt, lang });
                  return (
                    <Link
                      key={r.id}
                      to="/recordings/$id"
                      params={{ id: r.id }}
                      search={inspectSearchParams as never}
                      className="panel group overflow-hidden transition-colors hover:border-border-accent-coral"
                    >
                      <div className="relative aspect-video overflow-hidden bg-brand-obsidian">
                        <div className="h-full w-full transition-transform duration-500 group-hover:scale-105">
                          <RecordingThumb
                            recordingId={r.id}
                            thumbnailKey={r.thumbnail_key}
                            thumbnailUrl={r.thumbnail_url}
                          />
                        </div>
                        <span className="pointer-events-none absolute inset-0 grid place-items-center bg-brand-obsidian/25 opacity-0 transition-opacity duration-200 group-hover:opacity-100">
                          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-primary-fill text-primary-fill-foreground shadow-lg ring-2 ring-white/20">
                            <Play
                              className="h-4 w-4 translate-x-0.5 fill-current"
                              aria-hidden="true"
                            />
                          </span>
                        </span>
                        {showTechColumns ? (
                          <span className="absolute left-2 top-2 rounded-md bg-brand-obsidian/80 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-white/95 backdrop-blur-xs">
                            {r.format}
                          </span>
                        ) : null}
                        <span className="absolute bottom-2 right-2 rounded-md bg-brand-obsidian/85 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-white">
                          {fmtDuration(r.duration_seconds)}
                        </span>
                      </div>
                      <div className="space-y-1 p-4">
                        <div className="truncate font-display text-sm font-semibold group-hover:text-primary">
                          {title}
                        </div>
                        <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                          {tgt ? <PlatformDot platform={tgt.platform} /> : null}
                          <span className="truncate">
                            {tgt ? tgt.display_name || `@${tgt.username}` : "Unknown channel"}
                          </span>
                        </div>
                        <div className="text-xs tabular-nums text-muted-foreground">
                          {fmtAgo(r.created_at)} · {fmtBytes(r.file_size_bytes)}
                          {r.resolution ? ` · ${r.resolution}` : ""}
                          {showTechColumns ? ` · ${r.storage_tier}` : ""}
                        </div>
                      </div>
                    </Link>
                  );
                })}
              </div>
            ) : (
              <section className="panel divide-y divide-border-subtle overflow-hidden">
                {recordings.map((r) => {
                  const tgt = r.target_id ? (targetById.get(r.target_id) ?? null) : null;
                  const title = formatRecordingTitle({ recording: r, target: tgt, lang });
                  return (
                    <Link
                      key={r.id}
                      to="/recordings/$id"
                      params={{ id: r.id }}
                      search={inspectSearchParams as never}
                      className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 transition-colors hover:bg-surface-2/55"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <div className="h-10 w-16 shrink-0 overflow-hidden rounded-md bg-brand-obsidian">
                          <RecordingThumb
                            recordingId={r.id}
                            thumbnailKey={r.thumbnail_key}
                            thumbnailUrl={r.thumbnail_url}
                            label=""
                          />
                        </div>
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium hover:text-primary">
                            {title}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                            {tgt ? <PlatformDot platform={tgt.platform} /> : null}
                            <span className="truncate">
                              {tgt ? tgt.display_name || `@${tgt.username}` : "Unknown channel"}
                            </span>
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-3 font-mono text-xs tabular-nums text-muted-foreground">
                        <span>{fmtDuration(r.duration_seconds)}</span>
                        <span>{fmtBytes(r.file_size_bytes)}</span>
                        {showTechColumns ? <span>{r.format}</span> : null}
                        <span>{fmtAgo(r.created_at)}</span>
                      </div>
                    </Link>
                  );
                })}
              </section>
            )}

            {recOffset > 0 || hasMoreRecs ? (
              <div className="flex items-center justify-between pt-1">
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {`Showing ${recOffset + 1}–${recOffset + recordings.length}`}
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={recOffset === 0 || recordingsQuery.isFetching}
                    onClick={() => setRecOffset(Math.max(0, recOffset - REC_PAGE_SIZE))}
                  >
                    Previous
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!hasMoreRecs || recordingsQuery.isFetching}
                    onClick={() => setRecOffset(recOffset + REC_PAGE_SIZE)}
                  >
                    Next
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </>
  );
}
