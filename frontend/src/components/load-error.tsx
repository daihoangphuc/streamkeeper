import { RefreshCw } from "lucide-react";
import { useContext } from "react";

import { describeApiError } from "@/lib/api-client";
import { useLang, useT } from "@/lib/i18n";
import { UserShellContext } from "@/lib/user-shell-context";
import { Button } from "@/components/ui/button";

/**
 * Shared error panel for failed data loads.
 *
 * Lives in components/ on purpose: route files are code-split by the TanStack
 * Router plugin, and non-route exports from a route module are not reliably
 * available to other modules at runtime.
 */
export function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const tr = useT();
  const inUserShell = useContext(UserShellContext);
  const described = describeApiError(error);
  return (
    <div role="alert" aria-live="polite" className="space-y-3 p-12 text-center">
      <div className="text-sm font-medium text-destructive">{described.title}</div>
      <p className="mx-auto max-w-md text-xs text-muted-foreground">{described.message}</p>
      {!inUserShell && described.hint ? (
        <p className="mx-auto max-w-md font-mono text-[11px] text-muted-foreground/80">
          {described.hint}
        </p>
      ) : null}
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> {tr("common.retry")}
      </Button>
    </div>
  );
}

export function InlineApiError({ error }: { error: unknown }) {
  useLang();
  const inUserShell = useContext(UserShellContext);
  if (!error) return null;
  const info = describeApiError(error);
  return (
    <div
      role="alert"
      aria-live="polite"
      className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3"
    >
      <div className="text-xs font-medium text-destructive">{info.title}</div>
      <div className="mt-0.5 text-[11px] text-muted-foreground">{info.message}</div>
      {!inUserShell && info.hint ? (
        <div className="mt-0.5 font-mono text-[10px] text-muted-foreground/80">{info.hint}</div>
      ) : null}
    </div>
  );
}
