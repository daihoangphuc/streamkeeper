import { cn } from "@/lib/utils";

interface BrandLogoProps {
  /** Wordmark sizing classes applied to the full horizontal logo. */
  className?: string;
  /** Compact shield icon classes used below 480px when `compactOnMobile` is enabled. */
  iconClassName?: string;
  /** Intrinsic width of the full wordmark SVG. */
  width?: number;
  /** Intrinsic height of the full wordmark SVG. */
  height?: number;
  /** Alt text (use empty string when the wrapping link already carries `aria-label`). */
  alt?: string;
  /** Render the 36x36 shield mark on narrow screens (<480px) so mobile header controls never collide. */
  compactOnMobile?: boolean;
  loading?: "eager" | "lazy";
}

/**
 * Theme-aware StreamKeeper logo switched purely via CSS `.dark` visibility so
 * light and dark themes never flash on first paint and dark mode stays identical
 * to the original `/logo.svg`.
 */
export function BrandLogo({
  className = "h-10 w-40",
  iconClassName = "h-9 w-9",
  width = 160,
  height = 40,
  alt = "",
  compactOnMobile = false,
  loading,
}: BrandLogoProps) {
  const fullWordmark = (
    <>
      <img
        src="/logo-light.svg"
        alt={alt}
        width={width}
        height={height}
        loading={loading}
        decoding="async"
        className={cn("block shrink-0 dark:hidden", className)}
      />
      <img
        src="/logo.svg"
        alt={alt}
        width={width}
        height={height}
        loading={loading}
        decoding="async"
        className={cn("hidden shrink-0 dark:block", className)}
      />
    </>
  );

  if (compactOnMobile) {
    return (
      <>
        <img
          src="/logo-icon.svg"
          alt={alt}
          width={36}
          height={36}
          loading={loading}
          decoding="async"
          className={cn("block shrink-0 min-[480px]:hidden", iconClassName)}
        />
        <span className="hidden items-center min-[480px]:inline-flex">{fullWordmark}</span>
      </>
    );
  }

  return fullWordmark;
}
