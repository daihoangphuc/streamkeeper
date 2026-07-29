import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { ChevronLeft, ChevronRight, Grid2X2, List, RefreshCw, Search } from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { PlatformDot, StatusPill } from "@/components/badges";
import { LoadError } from "@/components/load-error";
import { RecordingThumb } from "@/components/recording-thumb";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import type { RecordingOut, SessionOut, TargetOut } from "@/lib/api-types";
import { recordingsRepository, sessionsRepository, targetsRepository } from "@/lib/repositories";
import { useAsyncData } from "@/hooks/use-async-data";
import { indexBy, isDeleting, storageKeyLabel } from "@/lib/recording-display";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/recordings")({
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

const PAGE_SIZE = 24;
const LIST_GRID = "grid grid-cols-[minmax(0,3fr)_120px_110px_110px_120px] items-center gap-4";

type Joined = {
  recording: RecordingOut;
  session: SessionOut | null;
  target: TargetOut | null;
};

/**
 * GET /api/v1/recordings returns a bare list with no embedded target, so the
 * page joins recordings → sessions → targets through the repositories.
 */
function useRecordingsPage(offset: number) {
  return useAsyncData<{ rows: Joined[]; pageLength: number }>(async () => {
    const recordings = await recordingsRepository.list({ limit: PAGE_SIZE, offset });
    const sessions = await sessionsRepository.getMany([
      ...new Set(recordings.map((r) => r.session_id)),
    ]);
    const targets = await targetsRepository.list();
    const sessionById = indexBy(sessions, (s) => s.id);
    const targetById = indexBy(targets, (t) => t.id);
    const rows = recordings.map((recording) => {
      const session = sessionById.get(recording.session_id) ?? null;
      return {
        recording,
        session,
        target: session ? (targetById.get(session.target_id) ?? null) : null,
      };
    });
    return { rows, pageLength: recordings.length };
  }, [offset]);
}

function Recordings() {
  const [offset, setOffset] = useState(0);
  const [view, setView] = useState<"grid" | "list">("grid");
  const [query, setQuery] = useState("");
  const state = useRecordingsPage(offset);

  const rows = state.data?.rows ?? [];
  const pageLength = state.data?.pageLength ?? 0;
  const hasNextPage = pageLength === PAGE_SIZE;
  const term = query.trim().toLowerCase();
  const filtered = term
    ? rows.filter(
        (row) =>
          row.recording.storage_key.toLowerCase().includes(term) ||
          (row.target?.username ?? "").toLowerCase().includes(term),
      )
    : rows;

  return (
    <>
      <Topbar
        title="Recordings"
        subtitle={
          state.initialLoading
            ? "Loading recordings…"
            : state.error
              ? "Could not load recordings"
              : `${pageLength} bản ghi · offset ${offset} · GET /api/v1/recordings`
        }
        actions={
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" onClick={state.refetch} disabled={state.loading}>
              <RefreshCw className={cn("h-3.5 w-3.5", state.loading && "animate-spin")} /> Refresh
            </Button>
            <div className="flex overflow-hidden rounded-md border border-border">
              <button
                onClick={() => setView("grid")}
                aria-label="Grid view"
                className={cn("grid h-8 w-8 place-items-center", view === "grid" && "bg-accent")}
              >
                <Grid2X2 className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => setView("list")}
                aria-label="List view"
                className={cn("grid h-8 w-8 place-items-center", view === "list" && "bg-accent")}
              >
                <List className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        }
      />

      <div className="space-y-4 p-6">
        <div className="relative max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Lọc theo storage key hoặc username…"
            className="bg-surface pl-9 font-mono"
          />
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
          <div className="panel p-14 text-center text-sm text-muted-foreground">
            {rows.length === 0
              ? "Chưa có bản ghi nào ở trang này."
              : `Không có kết quả cho “${query}”.`}
          </div>
        ) : view === "grid" ? (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {filtered.map((row) => (
              <RecordingCard key={row.recording.id} row={row} />
            ))}
          </div>
        ) : (
          <section className="panel overflow-hidden">
            <div
              className={cn(
                LIST_GRID,
                "border-b border-border px-5 py-2.5 font-mono text-[10px] uppercase tracking-wider text-muted-foreground",
              )}
            >
              <span>storage_key</span>
              <span>duration</span>
              <span>size</span>
              <span>format</span>
              <span>created</span>
            </div>
            <div className="divide-y divide-border">
              {filtered.map((row) => (
                <Link
                  key={row.recording.id}
                  to="/recordings/$id"
                  params={{ id: row.recording.id }}
                  className={cn(LIST_GRID, "px-5 py-3 transition hover:bg-surface-2/40")}
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm">
                      {storageKeyLabel(row.recording.storage_key)}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                      {row.target ? <PlatformDot platform={row.target.platform} /> : null}
                      {row.target ? `@${row.target.username}` : "target không xác định"}
                    </div>
                  </div>
                  <span className="font-mono text-xs text-muted-foreground">
                    {fmtDuration(row.recording.duration_seconds)}
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {fmtBytes(row.recording.file_size_bytes)}
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {row.recording.format}
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {fmtAgo(row.recording.created_at)}
                  </span>
                </Link>
              ))}
            </div>
          </section>
        )}

        {/* The endpoint returns no total, so paging is offset-based only. */}
        <div className="flex items-center justify-between">
          <span className="font-mono text-[11px] text-muted-foreground">
            offset {offset} · limit {PAGE_SIZE}
          </span>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={offset === 0 || state.loading}
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
            >
              <ChevronLeft className="h-3.5 w-3.5" /> Trước
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!hasNextPage || state.loading}
              onClick={() => setOffset(offset + PAGE_SIZE)}
            >
              Sau <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}

function RecordingCard({ row }: { row: Joined }) {
  const r = row.recording;
  return (
    <Link
      to="/recordings/$id"
      params={{ id: r.id }}
      className="panel group overflow-hidden transition hover:border-primary/40"
    >
      <div className="scanline relative aspect-video overflow-hidden bg-black">
        <div className="h-full w-full transition duration-500 group-hover:scale-105">
          <RecordingThumb recordingId={r.id} thumbnailKey={r.thumbnail_key} />
        </div>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/80 to-transparent" />
        <span className="absolute left-2 top-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-primary backdrop-blur">
          {r.format}
        </span>
        <span className="absolute bottom-2 right-2 rounded bg-background/85 px-1.5 py-0.5 font-mono text-[10px]">
          {fmtDuration(r.duration_seconds)}
        </span>
        {r.state !== "active" ? (
          <span className="absolute right-2 top-2">
            <StatusPill status={isDeleting(r) ? "deleting" : r.state} />
          </span>
        ) : null}
      </div>
      <div className="space-y-1 p-4">
        <div className="truncate text-sm font-medium">{storageKeyLabel(r.storage_key)}</div>
        <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
          {row.target ? <PlatformDot platform={row.target.platform} /> : null}
          <span className="truncate">
            {row.target ? `@${row.target.username}` : "target không xác định"}
          </span>
        </div>
        <div className="font-mono text-[11px] text-muted-foreground">
          {fmtBytes(r.file_size_bytes)} · {r.resolution ?? "—"} · {r.format} · {r.storage_tier}
        </div>
        <div className="font-mono text-[11px] text-muted-foreground">{fmtAgo(r.created_at)}</div>
      </div>
    </Link>
  );
}
