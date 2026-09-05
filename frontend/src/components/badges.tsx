import { cn } from "@/lib/utils";

export function TikTokIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64c.298-.002.595.042.88.13V9.4a6.33 6.33 0 0 0-1-.08A6.34 6.34 0 0 0 3 15.66a6.34 6.34 0 0 0 10.86 4.43c.4-.38.74-.82 1.01-1.31V9.48a8.16 8.16 0 0 0 4.72 1.48V7.51a4.88 4.88 0 0 1-.001-.82h.001z" />
    </svg>
  );
}

/**
 * Platform is a free-form string in PlatformOut.code (the doc never enumerates
 * an enum), so styles are looked up with a safe fallback instead of a closed
 * union tied to mock data.
 */
const PLATFORM_STYLES: Record<string, { label: string; color: string }> = {
  tiktok: { label: "TikTok", color: "bg-black text-white border-border" },
  dummy: { label: "DM", color: "bg-muted-foreground text-background" },
};

export function PlatformDot({ platform, className }: { platform: string; className?: string }) {
  const norm = (platform || "").toLowerCase();
  if (norm === "tiktok") {
    return (
      <span
        title="TikTok"
        className={cn(
          "inline-flex h-4 items-center gap-1 rounded bg-[#010101] dark:bg-[#161823] px-1.5 font-mono text-[9px] font-semibold tracking-wider text-white border border-border/50",
          className,
        )}
      >
        <TikTokIcon className="h-2.5 w-2.5 shrink-0 fill-current text-[#25F4EE] drop-shadow-[0_0_2px_#FE2C55]" />
        <span className="font-sans text-[10px] font-semibold text-white">TikTok</span>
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
      className={cn(
        "inline-flex h-4 items-center rounded px-1 font-mono text-[9px] font-bold uppercase tracking-wider",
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
  // Trang thai non-active cua recording session (tranh roi vao fallback xam).
  pending: "border-border bg-surface-2 text-muted-foreground",
  claimed: "border-signal/40 bg-signal/10 text-signal",
  finalizing: "border-signal/40 bg-signal/10 text-signal",
  // "finished" la terminal success ma edge worker ghi qua /nodes/finish-job
  // (khac voi "completed" cua master finalize) — phai hien mau thanh cong.
  finished: "border-success/40 bg-success/10 text-success",
  orphaned: "border-warn/40 bg-warn/10 text-warn",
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
