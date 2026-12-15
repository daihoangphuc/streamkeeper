import * as React from "react";

import { cn } from "@/lib/utils";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      className={cn(
        "touch-44 flex h-10 w-full rounded-[10px] border border-input bg-input-bg px-3.5 py-2 text-base text-foreground shadow-(--shadow-input) ring-offset-background transition-[border-color,box-shadow,background-color] duration-150 ease-smooth hover:border-border-hover file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-text-muted focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm lg:h-9.5",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
