import { type I18nKey, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export function TikTokIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64c.298-.002.595.042.88.13V9.4a6.33 6.33 0 0 0-1-.08A6.34 6.34 0 0 0 3 15.66a6.34 6.34 0 0 0 10.86 4.43c.4-.38.74-.82 1.01-1.31V9.48a8.16 8.16 0 0 0 4.72 1.48V7.51a4.88 4.88 0 0 1-.001-.82h.001z" />
    </svg>
  );
}

const PLATFORM_STYLES: Record<string, { label: string; color: string }> = {
  tiktok: { label: "TikTok", color: "platform-dark border-border" },
  dummy: { label: "DM", color: "bg-muted-foreground text-background" },
};

export function PlatformDot({ platform, className }: { platform: string; className?: string }) {
  const norm = (platform || "").toLowerCase();
  if (norm === "tiktok") {
    return (
      <span
        title="TikTok"
        dir="ltr"
        className={cn(
          "platform-tiktok inline-flex h-4 items-center gap-1 rounded border border-border/50 px-1.5 font-mono text-[10px] font-semibold tracking-wider",
          className,
        )}
      >
        <TikTokIcon className="platform-tiktok-icon h-2.5 w-2.5 shrink-0 fill-current" />
        <span className="font-sans text-[10px] font-semibold">TikTok</span>
      </span>
    );
  }

  const style = PLATFORM_STYLES[norm] ?? {
    label: norm.slice(0, 2).toUpperCase(),
    color: "bg-muted-foreground text-background",
  };
  return (
    <span
      title={platform}
      dir="ltr"
      className={cn(
        "inline-flex h-4 items-center rounded px-1 font-mono text-[10px] font-bold tracking-tight",
        style.color,
        className,
      )}
    >
      {style.label}
    </span>
  );
}

export function LiveBadge({
  live,
  friendly = false,
  className,
}: {
  live: boolean;
  friendly?: boolean;
  className?: string;
}) {
  const tr = useT();
  if (!live) {
    if (friendly) {
      return (
        <span className={cn("text-[11px] font-medium text-muted-foreground", className)}>
          {tr("badge.offline")}
        </span>
      );
    }
    return <span className={cn("data-label", className)}>offline</span>;
  }
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded border border-live/25 bg-live/10 px-1.5 py-0.5 text-[10px] font-semibold text-live",
        !friendly && "font-mono font-medium",
        className,
      )}
    >
      <span className="pulse-live h-1.5 w-1.5 rounded-full bg-live" aria-hidden="true" />
      {friendly ? tr("badge.live") : "live"}
    </span>
  );
}

const FRIENDLY_STATUS_KEYS: Record<string, I18nKey> = {
  active: "badge.status.active",
  paused: "badge.status.paused",
  recording: "badge.status.recording",
  idle: "badge.status.idle",
  error: "badge.status.error",
  deleting: "badge.status.deleting",
  stopping: "badge.status.stopping",
  finalizing: "badge.status.finalizing",
  completed: "badge.status.completed",
  finished: "badge.status.finished",
  failed: "badge.status.failed",
  pending: "badge.status.pending",
  claimed: "badge.status.claimed",
};

const STATUS_STYLES: Record<string, string> = {
  idle: "border-border bg-surface-2 text-muted-foreground",
  paused: "border-border bg-surface-2 text-muted-foreground",
  pending: "border-border bg-surface-2 text-muted-foreground",
  claimed: "border-signal/25 bg-signal/10 text-signal",
  finalizing: "border-signal/25 bg-signal/10 text-signal",
  finished: "border-success/25 bg-success/10 text-success",
  orphaned: "border-warn/25 bg-warn/10 text-warn",
  recording: "border-record/25 bg-record/10 text-record",
  stopping: "border-signal/25 bg-signal/10 text-signal",
  completed: "border-success/25 bg-success/10 text-success",
  active: "border-success/25 bg-success/10 text-success",
  failed: "border-destructive/25 bg-destructive/10 text-destructive",
  error: "border-destructive/25 bg-destructive/10 text-destructive",
  deleting: "border-destructive/25 bg-destructive/10 text-destructive",
};

export function StatusPill({
  status,
  friendly = false,
  className,
}: {
  status: string;
  friendly?: boolean;
  className?: string;
}) {
  const tr = useT();
  const statusKey = FRIENDLY_STATUS_KEYS[status];
  const label = friendly ? (statusKey ? tr(statusKey) : status) : status;
  return (
    <span
      className={cn(
        "inline-flex w-fit items-center rounded border px-1.5 py-0.5 text-[10px] font-medium",
        !friendly && "font-mono",
        STATUS_STYLES[status] ?? "border-border bg-surface-2 text-muted-foreground",
        className,
      )}
    >
      {label}
    </span>
  );
}
