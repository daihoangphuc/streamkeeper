import { memo } from "react";
import { Link } from "@tanstack/react-router";

import { PlatformDot } from "@/components/badges";
import type {
  DeleteProgressSnapshot,
  JoinedRecording,
} from "@/components/recordings/recording-card";
import { Checkbox } from "@/components/ui/checkbox";
import { DeleteProgressBar } from "@/components/upload-progress";
import { useDeleteProgress } from "@/hooks/use-live-events";
import { fmtAgo, fmtBytes, fmtDuration } from "@/lib/format";
import { type I18nKey, type Lang, type TranslationParams, useLang, useT } from "@/lib/i18n";
import {
  cancelPlaybackPrefetch,
  prefetchPlayback,
  schedulePlaybackPrefetch,
} from "@/lib/playback-prefetch";
import { formatRecordingTitle } from "@/lib/recording-display";
import { cn } from "@/lib/utils";

const ADMIN_LIST_GRID =
  "grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 lg:grid-cols-[28px_minmax(0,3fr)_120px_110px_110px_120px] lg:items-center lg:gap-4";
const USER_LIST_GRID =
  "grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 lg:grid-cols-[28px_minmax(0,3fr)_120px_110px_130px] lg:items-center lg:gap-4";
const LIST_CELL =
  "col-start-2 flex items-center justify-between gap-3 lg:col-start-auto lg:block lg:min-w-0";
const LIST_LABEL = "data-label lg:hidden";

const RecordingsListRow = memo(function RecordingsListRow({
  row,
  isSelected,
  progress,
  onToggle,
  isAdmin,
  gridClass,
  lang,
  tr,
  unknownTargetLabel,
  deferRender = false,
}: {
  row: JoinedRecording;
  isSelected: boolean;
  progress?: DeleteProgressSnapshot | null;
  onToggle: (id: string) => void;
  isAdmin: boolean;
  gridClass: string;
  lang: Lang;
  tr: (key: I18nKey, params?: TranslationParams) => string;
  unknownTargetLabel: string;
  deferRender?: boolean;
}) {
  const liveProgress = useDeleteProgress(row.recording.id);
  const activeProgress = progress ?? liveProgress;
  const title = formatRecordingTitle({
    recording: row.recording,
    session: row.session,
    target: row.target,
    lang,
  });

  return (
    <div
      style={
        deferRender ? { contentVisibility: "auto", containIntrinsicSize: "auto 68px" } : undefined
      }
      className="px-4 py-3 transition-colors hover:bg-surface-2/40 sm:px-5"
    >
      <div className={gridClass}>
        <Checkbox
          checked={isSelected}
          onCheckedChange={() => onToggle(row.recording.id)}
          aria-label={tr("recordings.selectItemAria", { title })}
          className="mt-0.5 lg:mt-0"
        />
        <Link
          to="/recordings/$id"
          params={{ id: row.recording.id }}
          onMouseEnter={() => schedulePlaybackPrefetch(row.recording.id)}
          onMouseLeave={() => cancelPlaybackPrefetch(row.recording.id)}
          onPointerDown={() => prefetchPlayback(row.recording.id)}
          className="min-w-0"
        >
          <div className="truncate text-sm font-medium hover:text-primary">{title}</div>
          <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
            {row.target ? <PlatformDot platform={row.target.platform} /> : null}
            <span className="min-w-0 truncate">
              {row.target
                ? row.target.display_name || `@${row.target.username}`
                : unknownTargetLabel}
            </span>
          </div>
        </Link>
        <div className={LIST_CELL}>
          <span className={LIST_LABEL}>{tr("recordings.colDuration")}</span>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {fmtDuration(row.recording.duration_seconds)}
          </span>
        </div>
        <div className={LIST_CELL}>
          <span className={LIST_LABEL}>{tr("recordings.colSize")}</span>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {fmtBytes(row.recording.file_size_bytes)}
          </span>
        </div>
        {isAdmin ? (
          <div className={LIST_CELL}>
            <span className={LIST_LABEL}>Format</span>
            <span className="font-mono text-xs text-muted-foreground">{row.recording.format}</span>
          </div>
        ) : null}
        <div className={LIST_CELL}>
          <span className={LIST_LABEL}>{tr("recordings.colCreated")}</span>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {fmtAgo(row.recording.created_at)}
          </span>
        </div>
      </div>
      {activeProgress ? <DeleteProgressBar progress={activeProgress} className="mt-2" /> : null}
    </div>
  );
});

export const RecordingsListTable = memo(function RecordingsListTable({
  rows,
  selected,
  deleteProgress,
  onToggle,
  isAdmin = false,
}: {
  rows: JoinedRecording[];
  selected: Set<string>;
  deleteProgress?: Record<string, DeleteProgressSnapshot | undefined>;
  onToggle: (id: string) => void;
  isAdmin?: boolean;
}) {
  const tr = useT();
  const lang = useLang();
  const gridClass = isAdmin ? ADMIN_LIST_GRID : USER_LIST_GRID;
  const unknownTargetLabel = tr("recordings.targetUnknown");

  return (
    <section className="panel overflow-hidden">
      <div
        className={cn(
          gridClass,
          "hidden border-b border-border-subtle bg-surface-2/75 px-5 py-3 data-label lg:grid",
        )}
      >
        <span />
        <span>{tr("recordings.colRecording")}</span>
        <span>{tr("recordings.colDuration")}</span>
        <span>{tr("recordings.colSize")}</span>
        {isAdmin ? <span>Format</span> : null}
        <span>{tr("recordings.colCreated")}</span>
      </div>
      <div className="divide-y divide-border-subtle">
        {rows.map((row, idx) => (
          <RecordingsListRow
            key={row.recording.id}
            row={row}
            isSelected={selected.has(row.recording.id)}
            progress={deleteProgress?.[row.recording.id] ?? null}
            onToggle={onToggle}
            isAdmin={isAdmin}
            gridClass={gridClass}
            lang={lang}
            tr={tr}
            unknownTargetLabel={unknownTargetLabel}
            deferRender={idx >= 8}
          />
        ))}
      </div>
    </section>
  );
});
