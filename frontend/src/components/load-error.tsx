import { RefreshCw } from "lucide-react";
import { describeApiError } from "@/lib/api-client";
import { Button } from "@/components/ui/button";

/**
 * Shared error panel for failed data loads.
 *
 * Lives in components/ on purpose: route files are code-split by the TanStack
 * Router plugin, and non-route exports from a route module are not reliably
 * available to other modules at runtime.
 */
export function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const described = describeApiError(error);
  return (
    <div className="space-y-3 p-12 text-center">
      <div className="text-sm font-medium text-destructive">{described.title}</div>
      <p className="mx-auto max-w-md text-xs text-muted-foreground">{described.message}</p>
      {described.hint ? (
        <p className="mx-auto max-w-md font-mono text-[11px] text-muted-foreground/80">
          {described.hint}
        </p>
      ) : null}
      <Button size="sm" variant="outline" onClick={onRetry}>
        <RefreshCw className="h-3.5 w-3.5" /> Thử lại
      </Button>
    </div>
  );
}
