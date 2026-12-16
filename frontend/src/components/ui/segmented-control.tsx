import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export type SegmentedOption<T extends string> = {
  value: T;
  label: string;
  icon?: ReactNode;
  /** Visually hide the label (icon-only segment); label is kept for screen readers. */
  iconOnly?: boolean;
};

/**
 * Pixel-exact segmented control (iOS-style).
 *
 * Geometry is derived from ONE set of tokens so the active thumb always fills its
 * slot edge-to-edge with an equal 3px inset on all four sides:
 *   - Outer radius 10px - 1px border - 3px padding = 6px exact concentric inner radius.
 *   - Mobile height 44px (h-11) -> thumb height 36px; icon-only slot w-9 (36px) = 1:1 square.
 *   - Desktop height 36px (lg:h-9) -> thumb height 28px; icon-only slot lg:w-7 (28px) = 1:1 square.
 * The thumb is a single absolutely-positioned layer that slides with a
 * compositor-only `translateX`, so switching never reflows or jitters.
 */
export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  size = "md",
  tone = "cobalt",
  className,
}: {
  value: T;
  onChange: (next: T) => void;
  options: ReadonlyArray<SegmentedOption<T>>;
  ariaLabel: string;
  size?: "sm" | "md";
  tone?: "cobalt" | "coral";
  className?: string;
}) {
  const activeIndex = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const count = options.length;

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn(
        "relative inline-grid shrink-0 self-center rounded-[10px] border border-border-subtle bg-surface-2/75 p-[3px] shadow-(--shadow-control) rtl:[--seg-dir:-1]",
        size === "sm" ? "h-9" : "h-11 lg:h-9",
        className,
      )}
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
      onKeyDown={(e) => {
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
          return;
        }
        e.preventDefault();
        const rtl = getComputedStyle(e.currentTarget).direction === "rtl";
        let next = activeIndex;
        if (e.key === "Home") next = 0;
        else if (e.key === "End") next = count - 1;
        else {
          const forward =
            e.key === "ArrowDown" || (e.key === "ArrowRight" ? !rtl : e.key === "ArrowLeft" && rtl);
          next = (activeIndex + (forward ? 1 : -1) + count) % count;
        }
        onChange(options[next].value);
        const btn = e.currentTarget.querySelectorAll<HTMLButtonElement>("button")[next];
        btn?.focus();
      }}
    >
      {/* Sliding thumb: exact 1-slot width, equal 3px inset on all 4 sides, 6px concentric radius. */}
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-y-[3px] start-[3px] rounded-[6px] transition-transform duration-200 ease-out motion-reduce:transition-none",
          tone === "coral"
            ? "bg-primary-fill shadow-(--shadow-primary)"
            : "bg-cobalt-soft shadow-[inset_0_0_0_1px_var(--color-cobalt-border),0_1px_2px_rgb(2_7_10/0.14)]",
        )}
        style={{
          width: `calc((100% - 6px) / ${count})`,
          transform: `translateX(calc(${activeIndex} * 100% * var(--seg-dir, 1)))`,
        }}
      />
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={opt.iconOnly ? opt.label : undefined}
            title={opt.iconOnly ? opt.label : undefined}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(opt.value)}
            className={cn(
              "relative z-[1] flex h-full items-center justify-center gap-1.5 rounded-[6px] text-xs font-semibold transition-colors duration-150",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0",
              opt.iconOnly ? (size === "sm" ? "w-7" : "w-9 lg:w-7") : "px-2.5 sm:px-3",
              active
                ? tone === "coral"
                  ? "text-primary-fill-foreground"
                  : "text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {opt.icon}
            {opt.iconOnly ? null : <span>{opt.label}</span>}
          </button>
        );
      })}
    </div>
  );
}
