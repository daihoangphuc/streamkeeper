import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export interface MobileCurvedSheetProps {
  children: ReactNode;
  className?: string;
}

/**
 * Curved Sheet Content Container for Mobile Web (< 768px / `md`).
 *
 * Below mobile hero headers or top banners, wraps primary content groups in a
 * sculpted arc sheet (`border-radius: 26px 26px 0 0`) with a translucent navy
 * surface (`#071124`) and crisp top rim highlight in Dark Mode (and a frosted
 * white mist sheet in Light Mode). On desktop (`>= 768px`) it collapses into a
 * transparent layout wrapper so desktop rhythm stays clean and uncluttered.
 */
export function MobileCurvedSheet({ children, className }: MobileCurvedSheetProps) {
  return (
    <div className={cn("mobile-curved-sheet", className)}>
      {/* Subtle centered arc rim indicator visible exclusively on mobile viewports */}
      <div aria-hidden="true" className="mb-5 flex justify-center md:hidden">
        <span className="h-1 w-10 rounded-full bg-border-hover/70" />
      </div>
      {children}
    </div>
  );
}
