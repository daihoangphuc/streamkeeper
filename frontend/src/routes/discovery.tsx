import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { CheckCircle2, ExternalLink, Loader2, Plus, Search } from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { LiveBadge, PlatformDot } from "@/components/badges";
import { LoadError } from "@/components/load-error";
import { describeApiError } from "@/lib/api-client";
import { API_LIMITS, type ProfileSearchOut, type ProfileSuggestionOut } from "@/lib/api-types";
import { discoveryRepository, targetsRepository } from "@/lib/repositories";
import { useAsyncData } from "@/hooks/use-async-data";
import { usePlatforms, useTargets } from "@/lib/queries";
import { fmtNumber } from "@/lib/format";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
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

const SEARCH_LIMIT = API_LIMITS.discoveryLimit.max;

function Discovery() {
  const tr = useT();
  const [q, setQ] = useState("live");
  const [platform, setPlatform] = useState("tiktok");
  // Only a committed search hits the API — not every keystroke.
  const [submitted, setSubmitted] = useState<{ q: string; platform: string; nonce: number } | null>(
    null,
  );

  const platformsState = usePlatforms();
  const targetsState = useTargets();
  const searchState = useAsyncData<ProfileSearchOut | null>(
    async () =>
      submitted
        ? discoveryRepository.search({
            q: submitted.q,
            platform: submitted.platform,
            limit: SEARCH_LIMIT,
          })
        : null,
    [submitted?.q, submitted?.platform, submitted?.nonce],
  );

  const result = searchState.data;
  const enabledPlatforms = (platformsState.data ?? []).filter((p) => p.is_enabled);
  const tracked = new Set((targetsState.data ?? []).map((t) => `${t.platform}:${t.username}`));

  function runSearch() {
    setSubmitted({
      q: q.trim().slice(0, API_LIMITS.discoveryQueryMaxLength),
      platform,
      nonce: Date.now(),
    });
  }

  return (
    <>
      <Topbar title={tr("page.discovery.title")} subtitle={tr("page.discovery.subtitle")} />

      <div className="space-y-6 p-6">
        <section className="panel grid-lines relative overflow-hidden">
          <div className="absolute inset-0 bg-gradient-to-br from-primary/5 via-transparent to-live/5" />
          <div className="relative p-5 sm:p-8">
            <div className="mx-auto max-w-2xl">
              <div className="mb-3 flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
                <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                Cross-platform search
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
                    placeholder={tr("page.discovery.heading")}
                    className="h-10 bg-surface pl-9 font-mono"
                    aria-label="Discovery query"
                  />
                </div>
                <Button
                  size="lg"
                  className="h-10 w-full sm:w-auto"
                  onClick={runSearch}
                  disabled={searchState.loading && !!submitted}
                >
                  {searchState.loading && submitted ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : null}
                  {tr("page.discovery.search")}
                </Button>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-muted-foreground">
                <span className="rounded bg-surface-2 px-1.5 py-0.5">q={q || "…"}</span>
                <span className="rounded bg-surface-2 px-1.5 py-0.5">platform={platform}</span>
                <span className="rounded bg-surface-2 px-1.5 py-0.5">limit={SEARCH_LIMIT}</span>
                {/* `cached` and `supported` come from ProfileSearchOut — never hardcoded. */}
                {result ? (
                  <span className="ml-auto flex items-center gap-2">
                    {result.cached ? (
                      <span className="text-success">✓ {tr("page.discovery.cached")}</span>
                    ) : null}
                    {result.supported ? null : (
                      <span className="text-destructive">
                        {tr("page.discovery.platformUnsupported")}
                      </span>
                    )}
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        </section>

        {!submitted ? (
          <div className="panel p-14 text-center text-sm text-muted-foreground">
            {tr("page.discovery.empty")}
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
          <div className="panel p-14 text-center text-sm text-muted-foreground">
            {tr("page.discovery.notFound").replace("{q}", submitted.q)}
          </div>
        ) : (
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
  const [state, setState] = useState<"idle" | "adding" | "added">("idle");
  const [error, setError] = useState<unknown>(null);
  const isTracked = tracked || state === "added";

  async function track() {
    setState("adding");
    setError(null);
    try {
      await targetsRepository.create({ platform: p.platform, username: p.username });
      setState("added");
      onTracked();
    } catch (err) {
      setError(err);
      setState("idle");
    }
  }

  return (
    <div className="panel flex flex-col gap-3 p-4 transition hover:border-primary/40">
      <div className="flex items-center gap-3">
        <div className="relative">
          {/* avatar_url is nullable in ProfileSuggestionOut — fall back to a monogram. */}
          {p.avatar_url ? (
            <img
              src={p.avatar_url}
              alt=""
              loading="lazy"
              className="h-12 w-12 rounded-full object-cover"
            />
          ) : (
            <div className="grid h-12 w-12 place-items-center rounded-full bg-surface-2 font-mono text-xs uppercase text-muted-foreground">
              {p.username.slice(0, 2)}
            </div>
          )}
          {p.is_live && (
            <span className="pulse-live absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-surface bg-live" />
          )}
        </div>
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

      <div className="grid grid-cols-2 gap-2 border-t border-border pt-3 font-mono text-[10px]">
        <div>
          <div className="uppercase tracking-wider text-muted-foreground">followers</div>
          <div className="font-sans text-sm font-semibold text-foreground">
            {fmtNumber(p.follower_count)}
          </div>
        </div>
        <div>
          <div className="uppercase tracking-wider text-muted-foreground">room</div>
          <div className="truncate font-sans text-sm font-semibold text-foreground">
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
