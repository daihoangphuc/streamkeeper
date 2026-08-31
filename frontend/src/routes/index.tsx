import { createFileRoute, Link } from "@tanstack/react-router";
import { Activity, ChevronRight, HardDrive, Pause, Play, Radio, Trash2, Film } from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { LiveBadge, PlatformDot, StatusPill } from "@/components/badges";
import { LoadError } from "@/components/load-error";
import { RecordingThumb } from "@/components/recording-thumb";
import { TargetAvatar } from "@/components/target-avatar";
import { fmtAgo, fmtBytes, fmtDuration, fmtTime } from "@/lib/format";
import type { RecordingOut, SessionOut, TargetOut } from "@/lib/api-types";
import { recordingsRepository, sessionsRepository, targetsRepository } from "@/lib/repositories";
import { qk, useRepoQuery } from "@/lib/queries";
import { indexBy, storageKeyLabel } from "@/lib/recording-display";
import { Button } from "@/components/ui/button";
import { useLiveEvents } from "@/hooks/use-live-events";
import { ApiHealthChip } from "@/components/health-status";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Overview — StreamKeeper" },
      {
        name: "description",
        content: "Live signal, active recordings, and archive throughput at a glance.",
      },
      { property: "og:title", content: "Overview — StreamKeeper" },
      {
        property: "og:description",
        content: "Live signal, active recordings, and archive throughput at a glance.",
      },
    ],
  }),
  component: Overview,
});

const RECENT_LIMIT = 24;
const TREND_DAYS = 14;

type OverviewData = {
  targets: TargetOut[];
  sessions: SessionOut[];
  recordings: RecordingOut[];
  targetByRecording: Map<string, TargetOut>;
};

function Overview() {
  const {
    events: liveEvents,
    paused,
    liveOverrides,
    simulated,
    status: streamStatus,
    error: streamError,
    togglePaused,
    clear,
  } = useLiveEvents();

  const state = useRepoQuery(qk.overview(RECENT_LIMIT), async () => {
    const targets = await targetsRepository.list();
    const recordings = await recordingsRepository.list({ limit: RECENT_LIMIT });

    // There is no "all sessions" endpoint — sessions are fetched per target,
    // limited to the live ones so the dashboard stays cheap.
    const liveTargets = targets.filter((t) => t.is_live).slice(0, 8);
    const sessionLists = await Promise.all(
      liveTargets.map((t) =>
        targetsRepository.listSessions(t.id, { limit: 5 }).catch(() => [] as SessionOut[]),
      ),
    );
    const sessions = sessionLists.flat();

    const parentSessions = await sessionsRepository.getMany([
      ...new Set(recordings.map((r) => r.session_id)),
    ]);
    const targetById = indexBy(targets, (t) => t.id);
    const sessionById = indexBy(parentSessions, (s) => s.id);
    const targetByRecording = new Map<string, TargetOut>();
    for (const r of recordings) {
      const session = sessionById.get(r.session_id);
      const target = session ? targetById.get(session.target_id) : undefined;
      if (target) targetByRecording.set(r.id, target);
    }

    return { targets, sessions, recordings, targetByRecording };
  });

  const targets = state.data?.targets ?? [];
  const sessions = state.data?.sessions ?? [];
  const recordings = state.data?.recordings ?? [];
  const targetByRecording = state.data?.targetByRecording ?? new Map<string, TargetOut>();

  const liveTargets = targets.filter((t) => liveOverrides[t.id] ?? t.is_live);
  const activeSessions = sessions.filter((s) => s.status === "recording");
  const pageStorage = recordings.reduce((sum, r) => sum + (r.file_size_bytes ?? 0), 0);
  const pageDuration = recordings.reduce((sum, r) => sum + (r.duration_seconds ?? 0), 0);

  return (
    <>
      <Topbar
        title="Overview"
        subtitle={
          state.error
            ? "Không tải được dữ liệu"
            : "GET /api/v1/targets · /recordings · /targets/{id}/sessions"
        }
        actions={
          <>
            {/* Real GET /healthz round-trip, replacing the hardcoded "api · 24ms". */}
            <ApiHealthChip />
            <Button asChild size="sm">
              <Link to="/targets">
                <Radio className="h-3.5 w-3.5" /> Add target
              </Link>
            </Button>
          </>
        }
      />

      <div className="space-y-6 p-6">
        {state.error ? (
          <div className="panel">
            <LoadError error={state.error} onRetry={state.refetch} />
          </div>
        ) : null}

        {/* KPI row — every figure is derived from loaded DTOs, no invented metrics. */}
        <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Kpi
            icon={<Radio className="h-4 w-4" />}
            label="Live now"
            value={state.initialLoading ? "—" : String(liveTargets.length)}
            accent="live"
            note={`trên ${targets.length} targets`}
          />
          <Kpi
            icon={<Activity className="h-4 w-4" />}
            label="Recording"
            value={state.initialLoading ? "—" : String(activeSessions.length)}
            accent="record"
            note="sessions đang ghi"
          />
          <Kpi
            icon={<HardDrive className="h-4 w-4" />}
            label="Archive (trang này)"
            value={state.initialLoading ? "—" : fmtBytes(pageStorage)}
            accent="signal"
            note={`${recordings.length} bản ghi · ${fmtDuration(pageDuration)}`}
          />
          <Kpi
            icon={<Film className="h-4 w-4" />}
            label="Paused targets"
            value={
              state.initialLoading
                ? "—"
                : String(targets.filter((t) => t.status === "paused").length)
            }
            accent="success"
            note="status = paused"
          />
        </section>

        {/* Hàng 2: biểu đồ nhịp lưu trữ theo ngày + phân bổ theo target.
            Cả hai đều tính tại FE từ danh sách recordings đã tải — không có số đo nào
            được bịa ra và không cần endpoint mới. grid-cols-1 tường minh: nếu thiếu,
            cột implicit của grid lấy max-content (nhãn ngày) làm tràn mobile. */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <section className="panel lg:col-span-2">
            <PanelHeader
              eyebrow={`derived · ${TREND_DAYS} ngày`}
              title="Nhịp lưu trữ theo ngày"
              action={<TrendLegend />}
            />
            <div className="p-5">
              {state.initialLoading ? (
                <div className="h-56 animate-pulse rounded bg-surface-2" />
              ) : (
                <ArchiveTrend recordings={recordings} />
              )}
            </div>
          </section>

          <section className="panel">
            <PanelHeader
              eyebrow="derived"
              title={`Dung lượng theo target (${recordings.length} bản ghi gần nhất)`}
            />
            <div className="space-y-3 p-5">
              {state.initialLoading ? (
                Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="h-8 animate-pulse rounded bg-surface-2" />
                ))
              ) : (
                <ByTarget recordings={recordings} targetByRecording={targetByRecording} />
              )}
            </div>
          </section>
        </div>

        {/* Hàng 3: ba cột đều nhau. */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <section className="panel">
            <PanelHeader
              eyebrow="live"
              title="Broadcasting now"
              action={
                <Link to="/targets" className="text-xs text-muted-foreground hover:text-foreground">
                  All targets →
                </Link>
              }
            />
            {state.initialLoading ? (
              <div className="space-y-3 p-5">
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="h-14 animate-pulse rounded bg-surface-2" />
                ))}
              </div>
            ) : (
              <div className="max-h-[420px] divide-y divide-border overflow-y-auto">
                {liveTargets.map((t) => {
                  const sess = activeSessions.find((s) => s.target_id === t.id);
                  return (
                    <div key={t.id} className="flex items-center gap-3 px-5 py-3.5">
                      <TargetAvatar
                        username={t.username}
                        displayName={t.display_name}
                        avatarUrl={t.avatar_url}
                        live
                        size={40}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <PlatformDot platform={t.platform} />
                          <span className="truncate font-medium">@{t.username}</span>
                          <LiveBadge live />
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                          {t.quality_pref} ·{" "}
                          {sess?.started_at
                            ? `started ${fmtAgo(sess.started_at)}`
                            : "chưa có session"}
                        </div>
                      </div>
                      <Link
                        to="/targets/$id"
                        params={{ id: t.id }}
                        className="touch-expand grid h-8 w-8 shrink-0 place-items-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <ChevronRight className="h-4 w-4" />
                      </Link>
                    </div>
                  );
                })}
                {liveTargets.length === 0 && (
                  <div className="p-10 text-center text-sm text-muted-foreground">
                    No live signal right now.
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="panel">
            <PanelHeader eyebrow="rec" title="Active sessions" />
            <div className="max-h-[420px] space-y-3 overflow-y-auto px-5 pb-5 pt-3">
              {activeSessions.map((s) => {
                const t = targets.find((x) => x.id === s.target_id);
                return (
                  <div key={s.id} className="panel-raised p-3">
                    <div className="flex items-center gap-2">
                      {t ? <PlatformDot platform={t.platform} /> : null}
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        @{t?.username ?? "—"}
                      </span>
                      <StatusPill status={s.status} />
                    </div>
                    <div className="mt-2 flex items-baseline justify-between font-mono text-[11px] text-muted-foreground">
                      <span>{s.quality ?? "—"}</span>
                      <span>{s.started_at ? fmtAgo(s.started_at) : "—"}</span>
                    </div>
                  </div>
                );
              })}
              {!state.initialLoading && activeSessions.length === 0 && (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  No active sessions.
                </div>
              )}
            </div>
          </section>

          <section className="panel">
            <PanelHeader
              eyebrow="sse · /api/v1/events/stream"
              title="Event stream"
              action={
                <div className="flex items-center gap-1.5">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${paused ? "bg-muted-foreground" : "pulse-live bg-live"}`}
                  />
                  <span className="mr-1 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                    {paused ? "paused" : "live"}
                  </span>
                  <button
                    onClick={togglePaused}
                    title={paused ? "Resume stream" : "Pause stream"}
                    className="touch-expand grid h-6 w-6 place-items-center rounded border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    {paused ? (
                      <Play className="h-3 w-3 fill-current" />
                    ) : (
                      <Pause className="h-3 w-3" />
                    )}
                  </button>
                  <button
                    onClick={clear}
                    title="Clear"
                    className="touch-expand grid h-6 w-6 place-items-center rounded border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              }
            />
            {simulated ? (
              <div className="border-b border-border bg-surface-2/40 px-5 py-2 font-mono text-[10px] text-muted-foreground">
                simulated feed — đang bật mock API
              </div>
            ) : streamError ? (
              <div className="border-b border-border bg-destructive/10 px-5 py-2 font-mono text-[10px] text-destructive">
                {streamError}
              </div>
            ) : (
              <div className="border-b border-border bg-surface-2/40 px-5 py-2 font-mono text-[10px] text-muted-foreground">
                SSE {streamStatus} — GET /api/v1/events/stream
              </div>
            )}
            <ol className="relative max-h-[420px] space-y-3 overflow-y-auto px-5 pb-5 pt-3">
              <span className="absolute bottom-3 left-[26px] top-4 w-px bg-border" aria-hidden />
              {liveEvents.slice(0, 20).map((e) => (
                <li key={e.id} className="relative flex gap-3">
                  <span className="mt-1 grid h-3 w-3 shrink-0 place-items-center rounded-full border border-border bg-surface">
                    <span className={`h-1.5 w-1.5 rounded-full ${eventColor(e.type)}`} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                        {fmtTime(e.at)}
                      </span>
                      <span className="font-mono text-[10px] text-primary">{e.type}</span>
                    </div>
                    <div className="mt-0.5 truncate text-xs">
                      {e.target && <span className="font-medium">@{e.target.username}</span>}
                      {e.target && <span className="text-muted-foreground"> · </span>}
                      <span className="text-muted-foreground">{e.message}</span>
                    </div>
                  </div>
                </li>
              ))}
              {liveEvents.length === 0 && (
                <li className="py-10 text-center text-xs text-muted-foreground">
                  Chưa có sự kiện nào.
                </li>
              )}
            </ol>
          </section>
        </div>

        <section className="panel">
          <PanelHeader
            eyebrow="archive"
            title="Latest recordings"
            action={
              <Link
                to="/recordings"
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                Full library →
              </Link>
            }
          />
          <div className="grid grid-cols-1 gap-3 p-5 sm:grid-cols-2 lg:grid-cols-4">
            {recordings.slice(0, 4).map((r) => {
              const t = targetByRecording.get(r.id) ?? null;
              return (
                <Link
                  key={r.id}
                  to="/recordings/$id"
                  params={{ id: r.id }}
                  className="group panel-raised overflow-hidden"
                >
                  <div className="scanline relative aspect-video overflow-hidden bg-black">
                    <div className="h-full w-full transition group-hover:scale-105">
                      <RecordingThumb recordingId={r.id} thumbnailKey={r.thumbnail_key} />
                    </div>
                    <div className="absolute inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-black/80 to-transparent px-2 py-1.5 font-mono text-[10px]">
                      <span className="uppercase text-primary">{r.format}</span>
                      <span className="text-white">{fmtDuration(r.duration_seconds)}</span>
                    </div>
                  </div>
                  <div className="p-3">
                    <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                      {t ? <PlatformDot platform={t.platform} /> : null}
                      <span className="truncate">{t ? `@${t.username}` : "—"}</span>
                    </div>
                    <div className="mt-1 line-clamp-1 text-sm font-medium">
                      {storageKeyLabel(r.storage_key)}
                    </div>
                    <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                      <span>{fmtBytes(r.file_size_bytes)}</span>
                      <span>{fmtAgo(r.created_at)}</span>
                    </div>
                  </div>
                </Link>
              );
            })}
            {!state.initialLoading && recordings.length === 0 && (
              <div className="col-span-full py-8 text-center text-xs text-muted-foreground">
                Chưa có bản ghi nào.
              </div>
            )}
          </div>
        </section>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ *
 * Biểu đồ "Nhịp lưu trữ theo ngày"
 *
 * Dữ liệu hoàn toàn lấy từ GET /api/v1/recordings (created_at,
 * file_size_bytes, duration_seconds) — không có endpoint thống kê nào nên
 * mọi con số được tính lại ở FE. Cột = dung lượng/ngày, đường gấp khúc =
 * số bản ghi/ngày (trục phụ), vẽ bằng SVG thuần để không thêm dependency.
 * ------------------------------------------------------------------ */

type DayBucket = {
  key: string;
  label: string;
  weekday: string;
  bytes: number;
  count: number;
  duration: number;
};

function dayKey(d: Date) {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function buildDailyBuckets(recordings: RecordingOut[], days: number): DayBucket[] {
  const weekdays = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
  const buckets = new Map<string, DayBucket>();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    buckets.set(dayKey(d), {
      key: dayKey(d),
      label: `${d.getDate()}/${d.getMonth() + 1}`,
      weekday: weekdays[d.getDay()],
      bytes: 0,
      count: 0,
      duration: 0,
    });
  }

  for (const r of recordings) {
    if (!r.created_at) continue;
    const at = new Date(r.created_at);
    if (Number.isNaN(at.getTime())) continue;
    at.setHours(0, 0, 0, 0);
    const bucket = buckets.get(dayKey(at));
    if (!bucket) continue; // bản ghi cũ hơn cửa sổ đang vẽ
    bucket.bytes += r.file_size_bytes ?? 0;
    bucket.count += 1;
    bucket.duration += r.duration_seconds ?? 0;
  }

  return [...buckets.values()];
}

function TrendLegend() {
  return (
    <div className="flex items-center gap-3 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm bg-gradient-to-t from-primary/40 to-primary" />
        dung lượng
      </span>
      <span className="flex items-center gap-1.5">
        <span className="h-1.5 w-1.5 rounded-full bg-signal" />
        số bản ghi
      </span>
    </div>
  );
}

function ArchiveTrend({ recordings }: { recordings: RecordingOut[] }) {
  const days = buildDailyBuckets(recordings, TREND_DAYS);
  const maxBytes = Math.max(1, ...days.map((d) => d.bytes));
  const maxCount = Math.max(1, ...days.map((d) => d.count));
  const totalBytes = days.reduce((sum, d) => sum + d.bytes, 0);
  const totalCount = days.reduce((sum, d) => sum + d.count, 0);
  const totalDuration = days.reduce((sum, d) => sum + d.duration, 0);
  const activeDays = days.filter((d) => d.count > 0).length;
  const busiest = days.reduce((best, d) => (d.bytes > best.bytes ? d : best), days[0]);

  if (totalCount === 0) {
    return (
      <div className="py-12 text-center text-xs text-muted-foreground">
        Chưa có bản ghi nào trong {TREND_DAYS} ngày gần đây.
      </div>
    );
  }

  // Toạ độ đường gấp khúc "số bản ghi" trong hệ 100x100 (viewBox), rồi đặt
  // overlay trên khung cột bằng preserveAspectRatio="none".
  const points = days.map((d, i) => {
    const x = days.length === 1 ? 50 : (i / (days.length - 1)) * 100;
    const y = 100 - (d.count / maxCount) * 100;
    return { x, y, day: d };
  });
  const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ");

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <TrendStat label="Tổng dung lượng" value={fmtBytes(totalBytes)} />
        <TrendStat
          label="Bản ghi"
          value={`${totalCount}`}
          note={`${activeDays} ngày có hoạt động`}
        />
        <TrendStat label="Tổng thời lượng" value={fmtDuration(totalDuration)} />
        <TrendStat
          label="Ngày cao nhất"
          value={busiest.bytes > 0 ? busiest.label : "—"}
          note={busiest.bytes > 0 ? fmtBytes(busiest.bytes) : undefined}
        />
      </div>

      <div className="relative pl-12 sm:pl-14">
        {/* Nhãn trục dung lượng */}
        <div className="absolute left-0 top-0 flex h-44 w-12 flex-col justify-between text-right font-mono text-[10px] text-muted-foreground">
          <span>{fmtBytes(maxBytes)}</span>
          <span>{fmtBytes(maxBytes / 2)}</span>
          <span>0</span>
        </div>

        <div className="relative h-44">
          {/* Lưới ngang */}
          <div className="pointer-events-none absolute inset-0 flex flex-col justify-between">
            <span className="h-px w-full bg-border/70" />
            <span className="h-px w-full bg-border/40" />
            <span className="h-px w-full bg-border/70" />
          </div>

          {/* Cột dung lượng */}
          <div className="absolute inset-0 flex items-end gap-1.5">
            {days.map((d) => {
              const pct = d.bytes > 0 ? Math.max(2, (d.bytes / maxBytes) * 100) : 0;
              return (
                <div
                  key={d.key}
                  className="group relative flex h-full min-w-0 flex-1 items-end"
                  title={`${d.weekday} ${d.label} — ${fmtBytes(d.bytes)} · ${d.count} bản ghi · ${fmtDuration(d.duration)}`}
                >
                  {d.bytes > 0 ? (
                    <div
                      className="w-full rounded-t bg-gradient-to-t from-primary/30 to-primary transition-opacity group-hover:opacity-80"
                      style={{ height: `${pct}%` }}
                    />
                  ) : (
                    <div className="h-px w-full bg-border" />
                  )}
                </div>
              );
            })}
          </div>

          {/* Đường số bản ghi (trục phụ) */}
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-hidden
          >
            <path
              d={linePath}
              fill="none"
              stroke="currentColor"
              strokeWidth={0.6}
              className="text-signal"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          <div className="pointer-events-none absolute inset-0">
            {points.map((p) => (
              <span
                key={p.day.key}
                className="absolute h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-signal"
                style={{ left: `${p.x}%`, top: `${p.y}%` }}
              />
            ))}
          </div>
        </div>

        {/* Nhãn ngày */}
        <div className="mt-2 flex gap-1.5">
          {days.map((d, i) => (
            <div
              key={d.key}
              className="min-w-0 flex-1 text-center font-mono text-[9px] leading-tight text-muted-foreground"
            >
              {/* Nhãn lẽ ẩn bằng display:none (không phải opacity) để không chiếm
                  min-content — 14 nhãn × 22px vốn là nguyên nhân đẩy tràn panel. */}
              <div className={i % 2 === 0 ? "" : "hidden sm:block"}>{d.label}</div>
            </div>
          ))}
        </div>
      </div>

      <p className="font-mono text-[10px] text-muted-foreground">
        Tính từ {recordings.length} bản ghi gần nhất · trục phợi tối đa {maxCount} bản ghi/ngày
      </p>
    </div>
  );
}

function TrendStat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="panel-raised p-3">
      <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 text-lg font-semibold tabular-nums tracking-tight">{value}</div>
      {note ? <div className="text-[10px] text-muted-foreground">{note}</div> : null}
    </div>
  );
}

function ByTarget({
  recordings,
  targetByRecording,
}: {
  recordings: RecordingOut[];
  targetByRecording: Map<string, TargetOut>;
}) {
  const totals = new Map<string, number>();
  for (const r of recordings) {
    const key = targetByRecording.get(r.id)?.username ?? "không xác định";
    totals.set(key, (totals.get(key) ?? 0) + (r.file_size_bytes ?? 0));
  }
  const rows = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const max = Math.max(1, ...rows.map(([, v]) => v));

  if (rows.length === 0) {
    return (
      <div className="py-8 text-center text-xs text-muted-foreground">
        Chưa có dữ liệu để tổng hợp.
      </div>
    );
  }

  return (
    <>
      {rows.map(([username, bytes]) => (
        <div key={username} className="space-y-1">
          <div className="flex items-baseline justify-between font-mono text-[11px]">
            <span className="truncate">@{username}</span>
            <span className="text-muted-foreground">{fmtBytes(bytes)}</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-background">
            <div
              className="h-full bg-gradient-to-r from-primary/50 to-primary"
              style={{ width: `${(bytes / max) * 100}%` }}
            />
          </div>
        </div>
      ))}
    </>
  );
}

function Kpi({
  icon,
  label,
  value,
  note,
  accent,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  note: string;
  accent: "live" | "record" | "signal" | "success";
}) {
  const accentMap = {
    live: "text-live",
    record: "text-record",
    signal: "text-signal",
    success: "text-success",
  } as const;
  return (
    <div className="panel relative overflow-hidden p-4">
      <div className="flex items-center justify-between">
        <span className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          {label}
        </span>
        <span
          className={`grid h-7 w-7 place-items-center rounded-md bg-surface-2 ${accentMap[accent]}`}
        >
          {icon}
        </span>
      </div>
      <div className="mt-2 flex items-baseline gap-1">
        <span className="text-3xl font-bold tabular-nums tracking-tight">{value}</span>
      </div>
      <div className="mt-1 text-[11px] text-muted-foreground">{note}</div>
    </div>
  );
}

function PanelHeader({
  eyebrow,
  title,
  action,
}: {
  eyebrow: string;
  title: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
      <div className="min-w-0">
        <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          {eyebrow}
        </div>
        <div className="truncate text-sm font-semibold">{title}</div>
      </div>
      {action}
    </div>
  );
}

function eventColor(type: string) {
  if (type.includes("failed")) return "bg-destructive";
  if (type.includes("completed")) return "bg-success";
  if (type.includes("started") || type.includes("live")) return "bg-live";
  if (type.includes("webhook")) return "bg-signal";
  return "bg-muted-foreground";
}
