import { cn } from "@/lib/utils";

export type AuroraVariant = "hero" | "workspace" | "subtle";

export interface AuroraBackgroundProps {
  /**
   * - `hero`: Full two-orb Obsidian + Royal Cobalt + Vibrant Coral glow for Landing, Auth, 404.
   * - `workspace`: Restrained corner ambience (12–18% opacity) so tables, thumbnails, and logs stay spotless.
   * - `subtle`: Ultra-light ambient wash for long-form prose and legal pages.
   */
  variant?: AuroraVariant;
  /** Fixed viewport backdrop or section-scoped overlay. */
  scoped?: boolean;
  className?: string;
}

/**
 * Reusable GPU-composited Aurora ambient background layer (`pointer-events: none`).
 * Automatically scales intensity down in Light Mode via CSS custom properties so
 * readability over cool mist (`#F4F7FC`) and white surfaces remains pristine.
 */
export function AuroraBackground({
  variant = "hero",
  scoped = false,
  className,
}: AuroraBackgroundProps) {
  const isHero = variant === "hero";
  const isWorkspace = variant === "workspace";

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none select-none overflow-hidden",
        scoped ? "absolute inset-0 z-0" : "fixed inset-0 z-0",
        className,
      )}
    >
      {/* Top-right warm Vibrant Coral radial glow */}
      <div
        className={cn(
          "absolute transform-gpu rounded-full will-change-transform",
          isHero
            ? "-top-44 -right-32 h-[540px] w-[540px] sm:-top-52 sm:-right-28 sm:h-[720px] sm:w-[720px] lg:h-[860px] lg:w-[860px]"
            : isWorkspace
              ? "-top-48 -right-40 h-[480px] w-[480px] sm:h-[620px] sm:w-[620px]"
              : "-top-44 -right-40 h-[420px] w-[420px] sm:h-[540px] sm:w-[540px]",
        )}
        style={{
          background:
            "radial-gradient(circle, rgba(252, 115, 77, 0.34) 0%, rgba(252, 115, 77, 0.08) 40%, transparent 72%)",
          opacity: isHero
            ? "var(--aurora-coral-opacity)"
            : isWorkspace
              ? "var(--aurora-workspace-coral)"
              : "calc(var(--aurora-workspace-coral) * 0.72)",
          transform: "translateZ(0)",
        }}
      />

      {/* Bottom-left deep Royal Cobalt radial glow */}
      <div
        className={cn(
          "absolute transform-gpu rounded-full will-change-transform",
          isHero
            ? "-bottom-52 -left-40 h-[620px] w-[620px] sm:-bottom-60 sm:-left-36 sm:h-[840px] sm:w-[840px] lg:h-[980px] lg:w-[980px]"
            : isWorkspace
              ? "-bottom-56 -left-44 h-[520px] w-[520px] sm:h-[680px] sm:w-[680px]"
              : "-bottom-48 -left-40 h-[460px] w-[460px] sm:h-[580px] sm:w-[580px]",
        )}
        style={{
          background:
            "radial-gradient(circle, rgba(9, 49, 141, 0.58) 0%, rgba(9, 49, 141, 0.16) 45%, transparent 75%)",
          opacity: isHero
            ? "var(--aurora-cobalt-opacity)"
            : isWorkspace
              ? "var(--aurora-workspace-cobalt)"
              : "calc(var(--aurora-workspace-cobalt) * 0.75)",
          transform: "translateZ(0)",
        }}
      />

      {/* Secondary soft mid-left cobalt atmospheric wash on hero screens */}
      {isHero ? (
        <div
          className="absolute left-[18%] top-[24%] h-[360px] w-[360px] transform-gpu rounded-full will-change-transform sm:h-[520px] sm:w-[520px]"
          style={{
            background:
              "radial-gradient(circle, rgba(9, 49, 141, 0.24) 0%, rgba(9, 49, 141, 0.05) 48%, transparent 74%)",
            opacity: "var(--aurora-cobalt-opacity)",
            transform: "translateZ(0)",
          }}
        />
      ) : null}
    </div>
  );
}
