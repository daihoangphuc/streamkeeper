import { useId } from "react";
import { cn } from "@/lib/utils";

type BrandLogoSize = "sm" | "md" | "lg";

interface BrandLogoProps {
  /** Render the full mark + wordmark lockup or the standalone square mark. */
  variant?: "full" | "icon";
  /** Optical size preset calibrated for footer (sm), header/sidebar (md), and login (lg). */
  size?: BrandLogoSize;
  /** Extra classes applied to the outer container. */
  className?: string;
  /** Extra classes applied to the square icon mark. */
  iconClassName?: string;
  /** Accessible brand label. Leave empty when wrapped by a link with `aria-label="StreamKeeper"`. */
  alt?: string;
  /** Collapse to the standalone icon mark below 480px so narrow mobile headers stay uncluttered. */
  compactOnMobile?: boolean;
}

const SIZE_STYLES: Record<BrandLogoSize, { gap: string; mark: string; text: string }> = {
  sm: {
    gap: "gap-2",
    mark: "h-7 w-7",
    text: "text-[16px]",
  },
  md: {
    gap: "gap-2.5",
    mark: "h-8 w-8 sm:h-9 sm:w-9",
    text: "text-[18px] sm:text-[19px]",
  },
  lg: {
    gap: "gap-3",
    mark: "h-9 w-9 sm:h-10 sm:w-10",
    text: "text-[21px] sm:text-[22px]",
  },
};

/**
 * Precision broadcast mark — 45° chamfered Split-S ("Stream" amber ribbon +
 * "Keeper" platinum archive half) paired with a corner tally LED on a machined
 * graphite hardware tile. Uses unique per-instance gradient IDs so multiple
 * mounted instances (header, footer, mobile drawer) never collide in the DOM.
 */
function BrandMark({ className }: { className?: string }) {
  const uid = useId().replace(/:/g, "");
  const bgId = `sk-bg-${uid}`;
  const glowId = `sk-glow-${uid}`;
  const rimId = `sk-rim-${uid}`;
  const amberId = `sk-amb-${uid}`;
  const platId = `sk-plt-${uid}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      focusable="false"
      className={cn(
        "shrink-0 rounded-[8px] shadow-[0_1px_2px_rgba(12,18,30,0.2),0_2px_6px_rgba(12,18,30,0.08)] transition-transform duration-200 ease-out group-hover:scale-[1.03] motion-reduce:transition-none motion-reduce:group-hover:scale-100 dark:shadow-none",
        className,
      )}
    >
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0d2254" />
          <stop offset="55%" stopColor="#060d1a" />
          <stop offset="100%" stopColor="#02070a" />
        </linearGradient>
        <radialGradient id={glowId} cx="28%" cy="20%" r="74%">
          <stop offset="0%" stopColor="#fc734d" stopOpacity="0.24" />
          <stop offset="100%" stopColor="#fc734d" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={rimId} x1="0" y1="0" x2="0" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#fc734d" stopOpacity="0.35" />
          <stop offset="100%" stopColor="#3b82f6" stopOpacity="0.22" />
        </linearGradient>
        <linearGradient
          id={amberId}
          x1="6.5"
          y1="6.5"
          x2="19.5"
          y2="18"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#ffb096" />
          <stop offset="50%" stopColor="#fc734d" />
          <stop offset="100%" stopColor="#d94826" />
        </linearGradient>
        <linearGradient
          id={platId}
          x1="12.5"
          y1="14"
          x2="25.5"
          y2="25.5"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#bfdbfe" />
        </linearGradient>
      </defs>

      <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" fill={`url(#${bgId})`} />
      <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" fill={`url(#${glowId})`} />
      <rect
        x="0.5"
        y="0.5"
        width="31"
        height="31"
        rx="7.5"
        stroke={`url(#${rimId})`}
        strokeWidth="1"
      />

      {/* Upper S — Live stream ribbon (amber, exact 45° bevels) */}
      <path
        d="M18.4 6.5 H10.0 L6.5 10.0 V14.25 L10.0 17.75 H14.8 L18.3 14.25 H11.45 L10.0 12.8 V11.45 L11.45 10.0 H18.4 Z"
        fill={`url(#${amberId})`}
      />

      {/* Lower S — Archival keeper half (platinum, mirrored 45° split) */}
      <path
        d="M17.2 14.25 L13.7 17.75 H20.55 L22.0 19.2 V20.55 L20.55 22.0 H6.5 V25.5 H22.0 L25.5 22.0 V17.75 L22.0 14.25 Z"
        fill={`url(#${platId})`}
      />

      {/* Corner broadcast tally LED (optically aligned with upper bar & right edge) */}
      <circle cx="23.25" cy="8.25" r="2.25" fill="#10b981" />
    </svg>
  );
}

/**
 * StreamKeeper brand lockup rendered with an inline vector mark and the app's
 * self-hosted Chakra Petch display typeface — sharp at every DPI, zero extra
 * network fetches, and zero theme-switch flash across light and dark modes.
 */
export function BrandLogo({
  variant = "full",
  size = "md",
  className,
  iconClassName,
  alt = "",
  compactOnMobile = false,
}: BrandLogoProps) {
  const preset = SIZE_STYLES[size];

  if (variant === "icon") {
    return (
      <span
        className={cn("inline-flex shrink-0 items-center justify-center", className)}
        role={alt ? "img" : undefined}
        aria-label={alt || undefined}
      >
        <BrandMark className={cn(preset.mark, iconClassName)} />
      </span>
    );
  }

  return (
    <span
      className={cn(
        "inline-flex shrink-0 select-none items-center leading-none",
        preset.gap,
        className,
      )}
    >
      <BrandMark className={cn(preset.mark, iconClassName)} />
      <span
        dir="ltr"
        aria-hidden={alt ? undefined : true}
        className={cn(
          "font-display leading-none tracking-[-0.025em] whitespace-nowrap",
          preset.text,
          compactOnMobile ? "hidden min-[480px]:inline-flex" : "inline-flex",
        )}
      >
        <span className="font-bold text-foreground">Stream</span>
        <span className="font-medium text-foreground/74">Keeper</span>
      </span>
      {alt && compactOnMobile ? <span className="sr-only min-[480px]:hidden">{alt}</span> : null}
    </span>
  );
}
