import * as React from "react";

import { cn } from "@/lib/utils";

export interface SwitchProps extends Omit<React.ComponentProps<"button">, "onChange" | "role"> {
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
}

/**
 * Accessible toggle switch using Vibrant Coral (`#FC734D`) active state
 * and crisp GPU-composited thumb transitions.
 */
function Switch({ checked, onCheckedChange, disabled, className, onClick, ...props }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented && !disabled) {
          onCheckedChange?.(!checked);
        }
      }}
      className={cn(
        "touch-expand relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors duration-150 ease-smooth focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50",
        checked
          ? "border-primary-fill bg-primary-fill shadow-[0_0_12px_-2px_rgba(252,115,77,0.55)]"
          : "border-border-hover bg-surface-2",
        className,
      )}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none block h-4.5 w-4.5 rounded-full shadow-sm transition-transform duration-150 ease-smooth",
          checked
            ? "translate-x-[22px] bg-primary-fill-foreground"
            : "translate-x-[2px] bg-foreground/85",
        )}
      />
    </button>
  );
}

export { Switch };
