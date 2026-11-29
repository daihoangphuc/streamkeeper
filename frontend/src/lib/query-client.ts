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
const _pendingKeys = new Set<string>();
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
  _pendingKeys.clear();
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
  if (wanted.has(k0)) return true;
  if (wanted.has("targets") && (k0 === "target" || k0 === "target-sessions")) return true;
  // Intentionally exclude "playback" and "recording-bundle" here so unrelated
  // SSE recording events never re-mint a signed URL and reset an active player.
  if (wanted.has("recordings") && (k0 === "recordings-page" || k0 === "recording")) return true;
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
