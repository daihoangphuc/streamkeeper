import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, ExternalLink, Loader2, Plus, Search, X } from "lucide-react";
import { lazyToast as toast } from "@/lib/lazy-toast";
import { Topbar } from "@/components/app-shell";
import { AdSlot } from "@/components/ads/ad-slot";
import { LiveBadge, PlatformDot } from "@/components/badges";
import { MobileCurvedSheet } from "@/components/mobile-curved-sheet";
import { TargetAvatar } from "@/components/target-avatar";
import { LoadError } from "@/components/load-error";
import { describeApiError, stripTrailingSlashes } from "@/lib/api-client";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  API_LIMITS,
  type ProfileSearchOut,
  type ProfileSuggestionOut,
  type TargetOut,
} from "@/lib/api-types";
import { discoveryRepository } from "@/lib/repositories/discovery";
import { targetsRepository } from "@/lib/repositories/targets";
import { prependTargetInCache } from "@/lib/live-cache-patch";
import { invalidateLiveQueries, usePlatforms, useTargets } from "@/lib/queries";
import { fmtNumber } from "@/lib/format";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import { useCurrentUser } from "@/lib/use-current-user";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type DiscoverySearch = {
  q?: string;
  platform?: string;
};

export const Route = createFileRoute("/discovery")({
  validateSearch: (search: Record<string, unknown>): DiscoverySearch => {
    const out: DiscoverySearch = {};
    if (typeof search.q === "string" && search.q) out.q = search.q;
    if (typeof search.platform === "string" && search.platform) out.platform = search.platform;
    return out;
  },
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
  component: DiscoveryPage,
});

// Limit to top 5 closest matches for fast realtime typeahead
const SEARCH_LIMIT = 5;

function safeExternalHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function DiscoveryPage() {
  const tr = useT();
  const initialSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { isAdmin } = useCurrentUser();
  const [q, setQ] = useState(initialSearch.q ?? "");
  const [debouncedQ, setDebouncedQ] = useState(
    (initialSearch.q ?? "").trim().slice(0, API_LIMITS.discoveryQueryMaxLength),
  );
  const [platform, setPlatform] = useState(initialSearch.platform ?? "tiktok");

  const platformsState = usePlatforms();
  const targetsState = useTargets();

  // Debounce query 250ms for automatic realtime typeahead search
  useEffect(() => {
    const trimmed = q.trim().slice(0, API_LIMITS.discoveryQueryMaxLength);
    const timer = setTimeout(() => {
      setDebouncedQ(trimmed);
    }, 250);
    return () => clearTimeout(timer);
  }, [q]);

  useEffect(() => {
    if (stripTrailingSlashes(router.state.location.pathname) !== "/discovery") return;
    const nextSearch: DiscoverySearch = {};
    if (debouncedQ) nextSearch.q = debouncedQ;
    if (platform !== "tiktok") nextSearch.platform = platform;
    if (
      (initialSearch.q ?? undefined) === nextSearch.q &&
      (initialSearch.platform ?? undefined) === nextSearch.platform
    ) {
      return;
    }
    void navigate({ search: nextSearch, replace: true, resetScroll: false });
  }, [navigate, router, debouncedQ, platform, initialSearch.q, initialSearch.platform]);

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

  // Live-confirm now runs server-side in the background: the first (uncached)
  // answer can arrive before is_live/avatar enrichment finishes. Refetch a few
  // times until the server marks the answer cached, then stop (bounded: 3).
  const confirmRetriesRef = useRef(0);
  useEffect(() => {
    confirmRetriesRef.current = 0;
  }, [activeQuery, platform]);
  useEffect(() => {
    const data = searchQuery.data;
    if (!activeQuery || !data || data.cached || confirmRetriesRef.current >= 3) return;
    const timer = setTimeout(() => {
      confirmRetriesRef.current += 1;
      void searchQuery.refetch();
    }, 1200);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery.data, activeQuery, platform]);

  const searchState = {
    data: searchQuery.data ?? null,
    loading: searchQuery.isFetching,
    error: searchQuery.error,
    refetch: () => void searchQuery.refetch(),
  };

  const result = searchState.data;
  const awaitingConfirm = Boolean(result && !result.cached && confirmRetriesRef.current < 3);
  const enabledPlatforms = (platformsState.data ?? []).filter((p) => p.is_enabled);
  const tracked = useMemo(
    () => new Set((targetsState.data ?? []).map((t) => `${t.platform}:${t.username}`)),
    [targetsState.data],
  );

  const handleTracked = useCallback(
    (created: TargetOut) => {
      prependTargetInCache(queryClient, created);
      invalidateLiveQueries(["overview-live"]);
    },
    [queryClient],
  );

  function runSearch() {
    const trimmed = q.trim().slice(0, API_LIMITS.discoveryQueryMaxLength);
    if (!trimmed) return;
    setDebouncedQ(trimmed);
  }

  return (
    <>
      <Topbar title={tr("page.discovery.title")} subtitle={tr("page.discovery.subtitle")} />

      <div className="page-container">
        <section className="panel-glass relative overflow-hidden">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-24 -right-24 h-64 w-64 rounded-full bg-coral-soft blur-3xl"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-24 -left-24 h-64 w-64 rounded-full bg-cobalt-soft blur-3xl"
          />
          <div className="relative p-5 sm:p-8">
            <div className="mx-auto max-w-2xl">
              <h2 className="font-display text-2xl font-bold tracking-[-0.025em] sm:text-3xl">
                {tr("page.discovery.heading")}
              </h2>
              <p className="mt-1.5 text-sm text-muted-foreground">
                {tr("page.discovery.description")}
              </p>
              <div className="mt-5 flex flex-col gap-2.5 sm:flex-row">
                {isAdmin || enabledPlatforms.length > 1 ? (
                  <Select value={platform} onValueChange={setPlatform}>
                    <SelectTrigger
                      aria-label={tr("page.discovery.platformLabel")}
                      className="h-11 w-full bg-input-bg sm:w-[144px] lg:h-10"
                    >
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
                ) : null}
                <div className="relative flex-1">
                  <Search
                    className="pointer-events-none absolute start-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    type="text"
                    inputMode="search"
                    name="q"
                    autoComplete="off"
                    spellCheck={false}
                    value={q}
                    maxLength={API_LIMITS.discoveryQueryMaxLength}
                    onChange={(e) => setQ(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        runSearch();
                      }
                    }}
                    placeholder={tr("page.discovery.inputPlaceholder")}
                    className="h-11 bg-input-bg ps-10 pe-10 font-mono lg:h-10"
                    aria-label={tr("page.discovery.queryAria")}
                  />
                  {searchState.loading ? (
                    <Loader2
                      className="pointer-events-none absolute end-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-primary"
                      aria-hidden="true"
                    />
                  ) : q ? (
                    <button
                      type="button"
                      onClick={() => {
                        setQ("");
                        setDebouncedQ("");
                      }}
                      className="touch-expand absolute end-1.5 top-1/2 grid h-8 w-8 -translate-y-1/2 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
                      aria-label={tr("page.discovery.clearQuery")}
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
                <Button
                  type="button"
                  size="lg"
                  className="h-11 w-full rounded-[10px] sm:w-auto lg:h-10"
                  onClick={runSearch}
                  disabled={searchState.loading || !q.trim()}
                >
                  {searchState.loading ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Search className="h-4 w-4" aria-hidden="true" />
                  )}
                  {tr("page.discovery.search")}
                </Button>
              </div>
              {result && (isAdmin || !result.supported) ? (
                <div className="mt-2 flex items-center justify-between font-mono text-[10px] tabular-nums">
                  <span className="text-muted-foreground">
                    {isAdmin ? `${result.results?.length ?? 0} suggestions` : null}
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

        <MobileCurvedSheet className="space-y-4">
          {!activeQuery ? (
            <div className="panel p-14 text-center text-sm text-muted-foreground">
              {q.trim().length === 1 ? tr("page.discovery.minChars") : tr("page.discovery.empty")}
            </div>
          ) : (searchState.loading || awaitingConfirm) &&
            (!result || (result.results?.length ?? 0) === 0) ? (
            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="panel sk-shimmer h-[196px] bg-surface-2/40" />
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
                <Button type="button" variant="outline" size="sm" onClick={searchState.refetch}>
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
                  {tr("page.discovery.foundResults", {
                    n: result.results.length,
                    q: activeQuery,
                  })}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {(result.results ?? []).map((p) => (
                  <SuggestionCard
                    key={`${p.platform}:${p.username}`}
                    suggestion={p}
                    tracked={tracked.has(`${p.platform}:${p.username}`)}
                    isAdmin={isAdmin}
                    onTracked={handleTracked}
                  />
                ))}
              </div>
            </div>
          )}
        </MobileCurvedSheet>
        <AdSlot placement="discovery_bottom" hidden={isAdmin} eager />
      </div>
    </>
  );
}

const SuggestionCard = memo(function SuggestionCard({
  suggestion: p,
  tracked,
  isAdmin = false,
  onTracked,
}: {
  suggestion: ProfileSuggestionOut;
  tracked: boolean;
  isAdmin?: boolean;
  onTracked: (created: TargetOut) => void;
}) {
  const tr = useT();
  const navigate = useNavigate();
  const [state, setState] = useState<"idle" | "adding" | "added">("idle");
  const [error, setError] = useState<unknown>(null);
  const isTracked = tracked || state === "added";

  async function track() {
    setState("adding");
    setError(null);
    try {
      const created = await targetsRepository.create({
        platform: p.platform,
        username: p.username,
        avatar_url: p.avatar_url,
        display_name: p.display_name,
      });
      setState("added");
      toast.success(tr("page.discovery.addedToast", { username: p.username }), {
        action: {
          label: isAdmin ? "View Targets" : tr("page.discovery.viewChannels"),
          onClick: () => {
            void navigate({ to: "/targets" });
          },
        },
      });
      onTracked(created);
    } catch (err) {
      setError(err);
      setState("idle");
    }
  }

  return (
    <div className="panel flex flex-col gap-3 p-4 transition-colors duration-150 hover:border-border-accent-coral">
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
              <CheckCircle2
                className="h-3.5 w-3.5 shrink-0 fill-signal text-background"
                aria-hidden="true"
              />
            )}
          </div>
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
            <PlatformDot platform={p.platform} />{" "}
            <span dir="ltr" className="min-w-0 truncate">
              @{p.username}
            </span>
          </div>
        </div>
        <LiveBadge live={p.is_live} friendly={!isAdmin} />
      </div>

      {isAdmin ? (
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
      ) : (
        <div className="flex items-center justify-between gap-2 border-t border-border pt-3 text-xs">
          <span className="text-muted-foreground">{tr("page.discovery.followers")}</span>
          <span className="font-semibold tabular-nums text-foreground">
            {fmtNumber(p.follower_count)}
          </span>
        </div>
      )}

      {error ? (
        <div role="alert" className="text-[11px] text-destructive">
          {describeApiError(error).message}
        </div>
      ) : null}

      <div className="flex gap-2">
        {safeExternalHttpUrl(p.profile_url) ? (
          <a
            href={safeExternalHttpUrl(p.profile_url) ?? undefined}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={tr("page.discovery.openProfileAria", { username: p.username })}
            className="touch-expand grid h-8 w-8 place-items-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
        ) : (
          <span
            aria-hidden="true"
            className="grid h-8 w-8 place-items-center rounded-md border border-border text-muted-foreground/40"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </span>
        )}
        {isTracked ? (
          <Button type="button" size="sm" variant="secondary" className="flex-1" disabled>
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />{" "}
            {tr("page.discovery.tracked")}
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            className="flex-1"
            onClick={track}
            disabled={state === "adding"}
          >
            {state === "adding" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            )}{" "}
            {tr("page.discovery.track")}
          </Button>
        )}
      </div>
    </div>
  );
});
