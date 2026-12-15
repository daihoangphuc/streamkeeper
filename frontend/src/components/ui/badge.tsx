/* eslint-disable react-refresh/only-export-components */

import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-lg border px-2.5 py-0.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
  {
    variants: {
      variant: {
        default:
          "border-transparent bg-primary-fill text-primary-fill-foreground hover:bg-primary-fill-hover",
        coral: "border-coral-border bg-coral-soft text-coral-text",
        cobalt: "border-cobalt-border bg-cobalt-soft text-cobalt-text",
        success: "border-status-live-border bg-status-live-soft text-status-live-text",
        warn: "border-warn/30 bg-warn/12 text-warn",
        secondary:
          "border-border-subtle bg-surface-2 text-secondary-foreground hover:bg-surface-2/80",
        destructive:
          "border-destructive/30 bg-destructive/15 text-destructive hover:bg-destructive/20",
        outline: "border-border-subtle text-foreground",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
