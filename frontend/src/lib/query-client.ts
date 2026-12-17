/**
 * Global TanStack QueryClient registry & cache purge hub (Layer 0 — zero repo/API deps).
 *
 * Keeping this isolated breaks circular imports between `api-client`,
 * `queries`, `repositories`, and live-event hooks while letting logout/401
 * handlers clear every in-memory cache in one place via `registerCachePurger`.
 */
import type { QueryClient } from "@tanstack/react-query";

let _globalQueryClient: QueryClient | null = null;
let _invalidationTimer: ReturnType<typeof setTimeout> | null = null;
let _calmTimer: ReturnType<typeof setTimeout> | null = null;
const _pendingKeys = new Set<string>();
const _calmKeys = new Set<string>();
const _cachePurgers = new Set<() => void>();

export function setGlobalQueryClient(qc: QueryClient): void {
  _globalQueryClient = qc;
}

export function getGlobalQueryClient(): QueryClient | null {
  return _globalQueryClient;
}

export function registerCachePurger(purger: () => void): () => void {
  _cachePurgers.add(purger);
  return () => {
    _cachePurgers.delete(purger);
  };
}

export function purgeGlobalQueryCache(): void {
  if (_invalidationTimer !== null) {
    clearTimeout(_invalidationTimer);
    _invalidationTimer = null;
  }
  if (_calmTimer !== null) {
    clearTimeout(_calmTimer);
    _calmTimer = null;
  }
  _pendingKeys.clear();
  _calmKeys.clear();
  if (_globalQueryClient) {
    _globalQueryClient.clear();
  }
  _cachePurgers.forEach((fn) => {
    try {
      fn();
    } catch {
      /* ignore individual cache purger errors during logout */
    }
  });
}

export function shouldInvalidateQuery(
  queryKey: readonly unknown[],
  wanted: ReadonlySet<string>,
): boolean {
  const k0 = String(queryKey[0] ?? "");
  const k1 = queryKey.length > 1 ? String(queryKey[1] ?? "") : "";
  if (wanted.has(k0)) return true;
  if (k1 && wanted.has(`${k0}:${k1}`)) return true;
  if (
    (k0 === "target-sessions" ||
      k0 === "target-recordings-page" ||
      k0 === "target-recordings-sidebar") &&
    k1 &&
    wanted.has(`target:${k1}`)
  ) {
    return true;
  }
  if (
    wanted.has("targets") &&
    (k0 === "target" || k0 === "target-sessions" || k0 === "target-recordings-sidebar")
  ) {
    return true;
  }
  // Note: "target-recordings-sidebar" intentionally excludes global
  // "recordings-list" so unrelated channels finishing recordings never refetch
  // the sidebar while a user is watching a video on /recordings/$id.
  if (
    wanted.has("recordings-list") &&
    (k0 === "recordings" ||
      k0 === "recordings-page" ||
      k0 === "admin-user-recordings-page" ||
      k0 === "target-recordings-page")
  ) {
    return true;
  }
  // Intentionally exclude "playback" and "recording-bundle" here so unrelated
  // SSE recording events never re-mint a signed URL and reset an active player.
  if (
    wanted.has("recordings") &&
    (k0 === "recordings-page" ||
      k0 === "recording" ||
      k0 === "admin-user-recordings-page" ||
      k0 === "target-recordings-page" ||
      k0 === "target-recordings-sidebar")
  ) {
    return true;
  }
  if (wanted.has("overview") && k0.startsWith("overview")) return true;
  return false;
}

export function invalidateLiveQueries(keys?: string[]): void {
  if (!_globalQueryClient) return;
  const targetKeys = keys ?? ["targets", "recordings", "overview", "worker-nodes"];
  targetKeys.forEach((k) => _pendingKeys.add(k));

  if (_invalidationTimer !== null) clearTimeout(_invalidationTimer);
  _invalidationTimer = setTimeout(() => {
    if (!_globalQueryClient) return;
    const wanted = new Set(_pendingKeys);
    void _globalQueryClient.invalidateQueries({
      predicate: (q) => shouldInvalidateQuery(q.queryKey, wanted),
    });
    _pendingKeys.clear();
    _invalidationTimer = null;
  }, 600);
}

/**
 * Slower debounced reconciliation channel used after surgical in-place cache
 * patches (e.g. bulk recording deletions) so pagination backfills cleanly once
 * the burst settles instead of refetching every 600ms.
 */
export function scheduleCalmReconcile(keys: string[], delayMs = 2200): void {
  if (!_globalQueryClient || keys.length === 0) return;
  keys.forEach((k) => _calmKeys.add(k));

  if (_calmTimer !== null) clearTimeout(_calmTimer);
  _calmTimer = setTimeout(() => {
    if (!_globalQueryClient) return;
    const wanted = new Set(_calmKeys);
    void _globalQueryClient.invalidateQueries({
      predicate: (q) => shouldInvalidateQuery(q.queryKey, wanted),
    });
    _calmKeys.clear();
    _calmTimer = null;
  }, delayMs);
}
