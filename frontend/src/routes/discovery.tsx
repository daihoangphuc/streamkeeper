import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { CheckCircle2, ExternalLink, Loader2, Plus, Search, X } from "lucide-react";
import { toast } from "sonner";
import { Topbar } from "@/components/app-shell";
import { LiveBadge, PlatformDot } from "@/components/badges";
import { TargetAvatar } from "@/components/target-avatar";
import { LoadError } from "@/components/load-error";
import { describeApiError } from "@/lib/api-client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { API_LIMITS, type ProfileSearchOut, type ProfileSuggestionOut } from "@/lib/api-types";
import { discoveryRepository, targetsRepository } from "@/lib/repositories";
import { usePlatforms, useTargets } from "@/lib/queries";
import { fmtNumber } from "@/lib/format";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useLang, useT } from "@/lib/i18n";
import { useCurrentUser } from "@/lib/use-current-user";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export const Route = createFileRoute("/discovery")({
  head: () => ({
    meta: [
      { title: "Discovery — StreamKeeper" },
      {
        name: "description",
        content: "Search profiles across platforms and add them to your watchlist.",
      },
      { property: "og:title", content: "Discovery — StreamKeeper" },
      {
        property: "og:description",
        content: "Search profiles across platforms and add them to your watchlist.",
      },
    ],
  }),
  component: Discovery,
});

// Giới hạn 5 kết quả giống nhất để tối ưu tốc độ realtime typeahead
const SEARCH_LIMIT = 5;

function Discovery() {
  const tr = useT();
  const lang = useLang();
  const vi = lang === "vi";
  const { isAdmin } = useCurrentUser();
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [platform, setPlatform] = useState("tiktok");

  const platformsState = usePlatforms();
  const targetsState = useTargets();

  // Debounce query 250ms de tim kiem realtime tu dong khi nguoi dung go
  useEffect(() => {
    const trimmed = q.trim().slice(0, API_LIMITS.discoveryQueryMaxLength);
    const timer = setTimeout(() => {
      setDebouncedQ(trimmed);
    }, 250);
    return () => clearTimeout(timer);
  }, [q]);

  const activeQuery = debouncedQ.length >= 2 ? debouncedQ : "";

  const searchQuery = useQuery<ProfileSearchOut | null>({
    queryKey: ["discovery-search", activeQuery, platform],
    queryFn: async () => {
      if (!activeQuery) return null;
      return discoveryRepository.search({
        q: activeQuery,
        platform,
        limit: SEARCH_LIMIT,
      });
    },
    enabled: Boolean(activeQuery),
    // While the next keystroke batch searches, keep the previous result list on
    // screen (with the spinner) instead of flashing skeletons — typeahead must
    // feel continuous even when a fresh uncached query takes a moment.
    placeholderData: keepPreviousData,
    staleTime: 60000,
    gcTime: 300000,
  });

  const searchState = {
    data: searchQuery.data ?? null,
    loading: searchQuery.isFetching,
    error: searchQuery.error,
    refetch: () => void searchQuery.refetch(),
  };

  const result = searchState.data;
  const enabledPlatforms = (platformsState.data ?? []).filter((p) => p.is_enabled);
  const tracked = new Set((targetsState.data ?? []).map((t) => `${t.platform}:${t.username}`));

  function runSearch() {
    const trimmed = q.trim().slice(0, API_LIMITS.discoveryQueryMaxLength);
    if (!trimmed) return;
    setDebouncedQ(trimmed);
  }

  return (
    <>
      <Topbar title={tr("page.discovery.title")} subtitle={tr("page.discovery.subtitle")} />

      <div className="page-container">
        <section className="panel grid-lines relative overflow-hidden">
          <div className="absolute inset-0 bg-gradient-to-br from-primary/5 via-transparent to-live/5" />
          <div className="relative p-5 sm:p-8">
            <div className="mx-auto max-w-2xl">
              <div className="mb-3 flex items-center gap-2 data-label">
                <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                {vi ? "Tìm kiếm kênh trực tuyến" : "Creator search"}
              </div>
              <h2 className="text-3xl font-bold tracking-tight">{tr("page.discovery.heading")}</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {tr("page.discovery.description")}
              </p>
              <div className="mt-5 flex flex-col gap-2 sm:flex-row">
                <Select value={platform} onValueChange={setPlatform}>
                  <SelectTrigger className="w-full bg-surface sm:w-[140px]">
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
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={q}
                    maxLength={API_LIMITS.discoveryQueryMaxLength}
                    onChange={(e) => setQ(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") runSearch();
                    }}
                    placeholder={tr("page.discovery.inputPlaceholder")}
                    className="h-10 bg-surface pl-9 pr-9 font-mono"
                    aria-label="Discovery query"
                  />
                  {searchState.loading ? (
                    <Loader2 className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-primary" />
                  ) : q ? (
                    <button
                      type="button"
                      onClick={() => {
                        setQ("");
                        setDebouncedQ("");
                      }}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                      aria-label="Clear query"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  ) : null}
                </div>
                <Button
                  size="lg"
                  className="h-10 w-full sm:w-auto"
                  onClick={runSearch}
                  disabled={searchState.loading || !q.trim()}
                >
                  {searchState.loading ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Search className="h-4 w-4" />
                  )}
                  {tr("page.discovery.search")}
                </Button>
              </div>
              {result ? (
                <div className="mt-2 flex items-center justify-between font-mono text-[10px]">
                  <span className="text-muted-foreground">
                    {result.results?.length ?? 0} kết quả gợi ý
                  </span>
                  <div>
                    {isAdmin && result.degraded ? (
                      <span className="text-warn">⚠ {tr("page.discovery.degraded")}</span>
                    ) : null}
                    {isAdmin && result.cached ? (
                      <span className="text-success">✓ {tr("page.discovery.cached")}</span>
                    ) : null}
                    {result.supported ? null : (
                      <span className="text-destructive">
                        {tr("page.discovery.platformUnsupported")}
                      </span>
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </section>

        {!activeQuery ? (
          <div className="panel p-14 text-center text-sm text-muted-foreground">
            {q.trim().length === 1
              ? "Nhập tối thiểu 2 ký tự để tìm kiếm..."
              : tr("page.discovery.empty")}
          </div>
        ) : searchState.loading && !result ? (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="panel h-[188px] animate-pulse bg-surface-2/40" />
            ))}
          </div>
        ) : searchState.error ? (
          <div className="panel">
            <LoadError error={searchState.error} onRetry={searchState.refetch} />
          </div>
        ) : !result || !result.results || result.results.length === 0 ? (
          result?.degraded ? (
            <div className="panel flex flex-col items-center gap-3 p-14 text-center">
              <p className="text-sm text-warn">{tr("page.discovery.degradedHint")}</p>
              <Button variant="outline" size="sm" onClick={searchState.refetch}>
                {tr("common.retry")}
              </Button>
            </div>
          ) : (
            <div className="panel p-14 text-center text-sm text-muted-foreground">
              {tr("page.discovery.notFound").replace("{q}", activeQuery)}
            </div>
          )
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                Tìm thấy <strong className="text-foreground">{result.results.length}</strong> kết
                quả cho "{activeQuery}"
              </span>
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {(result.results ?? []).map((p) => (
                <SuggestionCard
                  key={`${p.platform}:${p.username}`}
                  suggestion={p}
                  tracked={tracked.has(`${p.platform}:${p.username}`)}
                  onTracked={targetsState.refetch}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </>
  );
}

function SuggestionCard({
  suggestion: p,
  tracked,
  onTracked,
}: {
  suggestion: ProfileSuggestionOut;
  tracked: boolean;
  onTracked: () => void;
}) {
  const navigate = useNavigate();
  const [state, setState] = useState<"idle" | "adding" | "added">("idle");
  const [error, setError] = useState<unknown>(null);
  const isTracked = tracked || state === "added";

  async function track() {
    setState("adding");
    setError(null);
    try {
      await targetsRepository.create({
        platform: p.platform,
        username: p.username,
        avatar_url: p.avatar_url,
        display_name: p.display_name,
      });
      setState("added");
      toast.success(`Đã thêm @${p.username} vào danh sách theo dõi`, {
        action: {
          label: "Xem Targets",
          onClick: () => {
            void navigate({ to: "/targets" });
          },
        },
      });
      onTracked();
    } catch (err) {
      setError(err);
      setState("idle");
    }
  }

  return (
    <div className="panel flex flex-col gap-3 p-4 transition hover:border-primary/40">
      <div className="flex items-center gap-3">
        <TargetAvatar
          username={p.username}
          displayName={p.display_name}
          avatarUrl={p.avatar_url}
          live={p.is_live}
          size={48}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-semibold">{p.display_name ?? p.username}</span>
            {p.verified && (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 fill-signal text-background" />
            )}
          </div>
          <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
            <PlatformDot platform={p.platform} /> @{p.username}
          </div>
        </div>
        <LiveBadge live={p.is_live} />
      </div>

      <div className="grid grid-cols-2 gap-2 border-t border-border pt-3 text-[11px]">
        <div>
          <div className="data-label">followers</div>
          <div className="font-sans text-sm font-semibold tabular-nums text-foreground">
            {fmtNumber(p.follower_count)}
          </div>
        </div>
        <div>
          <div className="data-label">room</div>
          <div className="truncate font-sans text-sm font-semibold tabular-nums text-foreground">
            {p.room_id ?? "—"}
          </div>
        </div>
      </div>

      {error ? (
        <div className="text-[11px] text-destructive">{describeApiError(error).message}</div>
      ) : null}

      <div className="flex gap-2">
        {p.profile_url ? (
          <a
            href={p.profile_url}
            target="_blank"
            rel="noreferrer"
            aria-label={`Mở profile của @${p.username}`}
            className="grid h-8 w-8 place-items-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        ) : (
          <span
            title="profile_url = null"
            className="grid h-8 w-8 place-items-center rounded-md border border-border text-muted-foreground/40"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </span>
        )}
        {isTracked ? (
          <Button size="sm" variant="secondary" className="flex-1" disabled>
            <CheckCircle2 className="h-3.5 w-3.5" /> Tracked
          </Button>
        ) : (
          <Button size="sm" className="flex-1" onClick={track} disabled={state === "adding"}>
            {state === "adding" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}{" "}
            Track
          </Button>
        )}
      </div>
    </div>
  );
}
