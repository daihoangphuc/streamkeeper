import { cn } from "@/lib/utils";

/**
 * Platform is a free-form string in PlatformOut.code (the doc never enumerates
 * an enum), so styles are looked up with a safe fallback instead of a closed
 * union tied to mock data.
 */
const PLATFORM_STYLES: Record<string, { label: string; color: string }> = {
  tiktok: { label: "TT", color: "bg-live" },
  dummy: { label: "DM", color: "bg-muted-foreground" },
};

export function PlatformDot({ platform, className }: { platform: string; className?: string }) {
  const style = PLATFORM_STYLES[platform] ?? {
    label: platform.slice(0, 2).toUpperCase(),
    color: "bg-muted-foreground",
  };
  return (
    <span
      title={platform}
      className={cn(
        "inline-flex h-4 items-center rounded px-1 font-mono text-[9px] font-bold uppercase tracking-wider text-background",
        style.color,
        className,
      )}
    >
      {style.label}
    </span>
  );
}

export function LiveBadge({ live, className }: { live: boolean; className?: string }) {
  if (!live) {
    return (
      <span
        className={cn(
          "font-mono text-[10px] uppercase tracking-wider text-muted-foreground",
          className,
        )}
      >
        offline
      </span>
    );
  }
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded border border-live/40 bg-live/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-live",
        className,
      )}
    >
      <span className="pulse-live h-1.5 w-1.5 rounded-full bg-live" />
      live
    </span>
  );
}

const STATUS_STYLES: Record<string, string> = {
  idle: "border-border bg-surface-2 text-muted-foreground",
  paused: "border-border bg-surface-2 text-muted-foreground",
  recording: "border-record/40 bg-record/10 text-record",
  // `warn` is not a defined design token — use `signal` for in-between states.
  stopping: "border-signal/40 bg-signal/10 text-signal",
  completed: "border-success/40 bg-success/10 text-success",
  active: "border-success/40 bg-success/10 text-success",
  failed: "border-destructive/40 bg-destructive/10 text-destructive",
  error: "border-destructive/40 bg-destructive/10 text-destructive",
  deleting: "border-destructive/40 bg-destructive/10 text-destructive",
};

export function StatusPill({ status, className }: { status: string; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex w-fit items-center rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider",
        STATUS_STYLES[status] ?? "border-border bg-surface-2 text-muted-foreground",
        className,
      )}
    >
      {status}
    </span>
  );
}
