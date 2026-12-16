/* eslint-disable react-refresh/only-export-components */

import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-xl text-sm font-semibold cursor-pointer touch-manipulation transition-[color,background-color,border-color,box-shadow,opacity,transform] duration-150 ease-smooth active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 disabled:cursor-not-allowed [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "bg-primary-fill text-primary-fill-foreground shadow-(--shadow-primary) hover:bg-primary-fill-hover hover:shadow-(--shadow-primary-hover)",
        destructive:
          "bg-destructive text-destructive-foreground shadow-(--shadow-control) hover:bg-destructive/90",
        outline:
          "border border-border-subtle bg-control-bg text-foreground shadow-(--shadow-control) hover:border-border-hover hover:bg-accent/80 hover:text-accent-foreground",
        secondary:
          "border border-cobalt-border bg-cobalt-soft text-cobalt-text hover:border-border-accent-blue hover:bg-cobalt-soft/85",
        ghost: "font-medium hover:bg-accent hover:text-accent-foreground",
        link: "font-medium text-primary underline-offset-4 hover:underline active:scale-100",
      },
      size: {
        // Unified compact-control scale (matches Input / SelectTrigger / shell toggles /
        // SegmentedControl): 44px on touch layouts (< lg), 36px on desktop.
        default: "h-11 px-4 py-2 lg:h-10",
        sm: "h-11 rounded-[10px] px-3.5 text-xs lg:h-9",
        xs: "h-8 rounded-[10px] px-2.5 text-xs lg:h-7",
        lg: "h-11 rounded-xl px-6 text-sm lg:h-11 lg:px-7",
        icon: "h-11 w-11 rounded-[10px] lg:h-9 lg:w-9",
        iconSm: "touch-44 h-8 w-8 rounded-[10px] lg:h-7 lg:w-7",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export type ButtonProps = React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  };

function Button({ className, variant, size, asChild = false, type, ...props }: ButtonProps) {
  const Comp = asChild ? Slot : "button";
  const resolvedProps = asChild ? props : { type: type ?? "button", ...props };
  return <Comp className={cn(buttonVariants({ variant, size, className }))} {...resolvedProps} />;
}

export { Button, buttonVariants };
