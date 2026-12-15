import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Database, RefreshCw } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { describeApiError } from "@/lib/api-client";
import { qk } from "@/lib/queries";
import { fetchSystemConfig } from "@/lib/system-api";
import { cn } from "@/lib/utils";

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

function errorText(error: unknown): string {
  const described = describeApiError(error);
  return described.hint ? `${described.message} · ${described.hint}` : described.message;
}

export function SystemConfigPanel() {
  const { data, error, refetch, isFetching } = useQuery({
    queryKey: qk.systemConfig(),
    queryFn: ({ signal }) => fetchSystemConfig(signal),
    staleTime: 60_000,
    retry: 1,
  });
  const [active, setActive] = useState(0);
  const group = data?.groups[Math.min(active, (data?.groups.length ?? 1) - 1)];

  return (
    <section className="panel">
      <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-4 py-3.5 sm:px-5">
        <div className="flex items-center gap-3">
          <span className="grid h-8 w-8 place-items-center rounded-xl border border-cobalt-border bg-cobalt-soft text-cobalt-text">
            <Database className="h-4 w-4" aria-hidden="true" />
          </span>
          <div>
            <div className="data-label">Allowlist · secrets masked</div>
            <h2 className="font-display text-sm font-semibold">Backend Configuration</h2>
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void refetch()}
          disabled={isFetching}
        >
          <RefreshCw className={cn("h-4 w-4", isFetching && "animate-spin")} aria-hidden="true" />
          <span className="sr-only">Refresh</span>
        </Button>
      </div>

      <div className="p-4 sm:p-5">
        {error ? (
          <div
            role="alert"
            className="mb-4 flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            {errorText(error)}
          </div>
        ) : null}
        {!data && !error ? (
          <div role="status" aria-busy="true" aria-label="Loading server configuration">
            <div className="mb-4 flex flex-wrap gap-2">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="sk-shimmer h-8 w-28 rounded-md bg-surface-2" />
              ))}
            </div>
            <div className="grid grid-cols-1 gap-x-8 md:grid-cols-2">
              {Array.from({ length: 10 }).map((_, i) => (
                <div
                  key={i}
                  className="flex items-center justify-between gap-4 border-b border-border/60 py-2"
                >
                  <div className="sk-shimmer h-4 w-32 rounded bg-surface-2" />
                  <div className="sk-shimmer h-4 w-20 rounded bg-surface-2" />
                </div>
              ))}
            </div>
          </div>
        ) : null}
        {data ? (
          <>
            <div className="mb-4 flex flex-wrap gap-2">
              {data.groups.map((g, i) => (
                <Button
                  key={g.name}
                  type="button"
                  aria-pressed={i === active}
                  variant={i === active ? "default" : "outline"}
                  size="sm"
                  onClick={() => setActive(i)}
                >
                  {g.label}
                </Button>
              ))}
            </div>
            {group ? (
              <div className="grid grid-cols-1 gap-x-8 md:grid-cols-2">
                {group.items.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-4 border-b border-border-subtle py-2.5"
                  >
                    <span
                      className="min-w-0 truncate text-xs text-muted-foreground"
                      title={item.key}
                    >
                      {item.label}
                    </span>
                    <span
                      className={cn(
                        "max-w-[55%] truncate font-mono text-xs",
                        item.sensitive && "text-warn",
                      )}
                      title={formatValue(item.value)}
                    >
                      {formatValue(item.value)}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
            <p className="mt-4 text-xs text-muted-foreground">
              {data.total} fields · read-only. Sensitive values are masked as <code>******</code>;
              update backend environment variables to change them.
            </p>
          </>
        ) : null}
      </div>
    </section>
  );
}
